import {createCameraSurface} from './camera-surface.js';
import {displayCompensation, layoutReference} from './layout-reference.js';

const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
// A spread column is half as wide as a single column. Both wheel endpoints
// must have a representable equivalent in the other layout and in saved views.
export const MIN_VIEW_ZOOM = .04, MAX_VIEW_ZOOM = 8;
const viewZoom = value => clamp(Number(value) || 1, MIN_VIEW_ZOOM, MAX_VIEW_ZOOM);

/** One scroll surface and one scale for both document columns. */
export function createWorkspace(root, {onChange = () => {}, onReadingGesture = () => {}, onCameraView = () => {}, panDiagnostics} = {}) {
  const reading = root.querySelector('.reading-pane'), notes = root.querySelector('.notes-pane');
  const viewport = document.createElement('div'); viewport.id = 'canvas-viewport'; viewport.tabIndex = -1;
  viewport.setAttribute('aria-label', 'PDF 与批注共同画布');
  const sheet = document.createElement('div'); sheet.id = 'canvas-sheet';
  const extent = document.createElement('div'); extent.id = 'canvas-extent';
  const surface = document.createElement('div'); surface.id = 'canvas-camera-surface';
  sheet.append(reading, notes); surface.append(sheet); extent.append(surface); viewport.append(extent); root.prepend(viewport);
  let canvasScale = 1, uiScale = 1, notesHeight = 0, pageHeight = 0, scrollFloor = 0;
  let wheelFrame = 0, wheelTimer = 0, pendingZoom = null, wheelZooming = false;
  let camera = null, wheelPreview = null, wheelView = null, wheelMetrics = null;
  // Extra scroll space only when a held zoom would push the grip past a
  // native scroll limit. Keep the settled frame unchanged on button release.
  let gripSpace = null;
  const area = root.parentElement;
  let reference = layoutReference(), density = displayCompensation(window.devicePixelRatio);
  area.style.zoom = density;
  function updateDensity() {
    const next = displayCompensation(window.devicePixelRatio);
    if (density === next) return;
    finishZoom();
    const left = viewport.scrollLeft, top = viewport.scrollTop;
    endPan(); density = next; area.style.zoom = density;
    layout(false); viewport.scrollTo({left, top, behavior:'instant'});
    onChange({kind:'display',gesture:false});
  }
  function watchDisplay() {
    matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`).addEventListener('change', () => {
      updateDensity(); watchDisplay();
    }, {once:true});
  }
  watchDisplay();
  window.addEventListener('resize',updateDensity);
  function referenceFor(view, pinned) {
    const preferred = parseFloat(area.style.getPropertyValue('--outline-width')) || 260;
    return layoutReference(view, pinned ? preferred : 0);
  }
  const baseWidth = () => reference.paperWidth * 2;
  let sideColumnRatio = 0;
  const widthRatio = () => sideColumnRatio ? sideColumnRatio*(sheet.hasAttribute('data-clean-reading')?2:3) :
    sheet.hasAttribute('data-clean-reading') ? .5 : 1;
  let nextInput=null;
  function afterUserInput(callback,signal) {
    if(signal.aborted)return;
    nextInput=callback;
    signal.addEventListener('abort',()=>{if(nextInput===callback)nextInput=null;},{once:true});
  }
  // Observe real input before right-pan and software zoom can claim the event.
  function observeInput(event){
    if(!nextInput||!event.isTrusted||camera)return;
    if(event.key==='Alt'||event.code==='AltLeft'||event.code==='AltRight')return;
    const callback=nextInput;nextInput=null;callback(event);
  }
  // offsetWidth rounds fractional layout widths. Deriving a zoom from it makes
  // page-relative positions drift by tens of pixels far down a long document.
  const ratio = () => uiScale * density;
  function layout(notify = true) {
    // A camera flight owns the surface matrix. Observer/content callbacks must
    // not restart page layout between its controlled animation frames.
    if((camera && !camera.preparing)||wheelPreview)return;
    // Read the viewport once before style writes; interleaving them forced a
    // whole-document layout for each individual wheel event.
    const width=viewport.clientWidth,height=viewport.clientHeight,gutter=viewport.offsetWidth-width;
    const sheetWidth=baseWidth()*widthRatio();
    sheet.style.width = `${sheetWidth}px`;
    const contentHeight=Math.max(pageHeight,notesHeight,height/canvasScale,scrollFloor/canvasScale);
    sheet.style.minHeight = `${contentHeight}px`;
    // A transformed surface reuses its layout and old bitmaps during zoom.
    // The separate extent owns scroll ranges; transformed overflow cannot leave
    // an unscaled phantom area or clip the final page at low zoom.
    const originX=gripSpace?.x??0,originY=gripSpace?.y??0;
    extent.style.height=`${Math.max(contentHeight*canvasScale+originY,gripSpace?.bottom??0)}px`;
    // Reserve the scrollbar gutter so the far edge stays reachable.
    const scaledWidth=sheetWidth*canvasScale;
    // A rounded clientWidth can exceed the real scrollport at fractional UI zoom.
    const extentWidth=Math.max((scaledWidth>width?scaledWidth+gutter:width)+originX,gripSpace?.right??0);
    extent.style.width=extentWidth>width?`${extentWidth}px`:'100%';
    sheet.style.left = `${Math.max(0,(width-sheetWidth*canvasScale)/2)+originX}px`;
    sheet.style.top = `${originY}px`;
    sheet.style.transform = `scale(${canvasScale})`;
    if(sheet.dataset.translationMode)sheet.style.setProperty('--translation-dot',`${8/(ratio()*canvasScale)}px`);
    sheet.dataset.scale = String(canvasScale);
    if(document.body.dataset.uiScale!==String(uiScale))document.body.dataset.uiScale = String(uiScale);
    if(notify)onChange({kind:'layout',gesture:wheelZooming});
  }
  // Resizing only changes the scrollport and its centering. The sheet stays painted.
  function endWindowResize() {scrollFloor=0;layout(false);}
  function gripView(scale, box, w) {
    const center=Math.max(0,(w-baseWidth()*widthRatio()*scale)/2);
    return {scale,left:center+pan.worldX*scale-(pan.x-box.left)/ratio()+viewport.clientLeft,
      top:pan.worldY*scale-(pan.y-box.top)/ratio()+viewport.clientTop};
  }
  function placeView(view, keepGrip, relayout=true) {
    const {left,top}=view;
    let space=null;
    if(keepGrip){
      const w=viewport.clientWidth,h=viewport.clientHeight;
      const maxX=Math.max(0,baseWidth()*widthRatio()*canvasScale-w);
      const maxY=Math.max(0,Math.max(pageHeight,notesHeight)*canvasScale-h);
      if(left<0||top<0||left>maxX||top>maxY){
        // The old scrollbars can disappear when the new extent lands. Include
        // the gutter so the native endpoint can reach the requested offset.
        space={x:Math.max(0,-left),y:Math.max(0,-top),
          right:left>maxX?Math.ceil(left+viewport.offsetWidth)+1:0,
          bottom:top>maxY?Math.ceil(top+viewport.offsetHeight)+1:0};
      }
    }
    const old=gripSpace;gripSpace=space;
    const changed=old?.x!==space?.x||old?.y!==space?.y||old?.right!==space?.right||old?.bottom!==space?.bottom;
    if(relayout||changed)layout(false);
    viewport.scrollTo({left:left+(space?.x??0),top:top+(space?.y??0),behavior:'instant'});
    if(!relayout&&changed){onChange({kind:'canvas',gesture:true});redrawObject();}
  }
  function syncWheelScroll() {
    if(!wheelPreview)return false;
    const base=wheelMetrics.base,x=viewport.scrollLeft,y=viewport.scrollTop;
    if(base.x===x && base.y===y)return false;
    if(pan?.zoomed){base.x=x;base.y=y;return true;}
    // Native scrolling may finish a compositor frame after the preview starts.
    // Incorporate that screen displacement once in the displayed view.
    const left=clamp(wheelView.left+x-base.x,0,Math.max(0,baseWidth()*widthRatio()*canvasScale-wheelMetrics.width));
    const top=clamp(wheelView.top+y-base.y,0,Math.max(0,Math.max(pageHeight,notesHeight)*canvasScale-wheelMetrics.height));
    base.x=x;base.y=y;
    wheelView={scale:canvasScale,left,top};
    return true;
  }
  function endWheelPreview() {
    if(!wheelPreview){wheelMetrics=null;return;}
    syncWheelScroll();
    const view=wheelView;
    wheelPreview.finish();wheelPreview=null;wheelView=null;wheelMetrics=null;delete viewport.dataset.cameraZoom;
    placeView(view,pan?.zoomed);
    redrawObject();
  }
  function cancelZoom() {
    if(wheelFrame)cancelAnimationFrame(wheelFrame);
    clearTimeout(wheelTimer);wheelFrame=0;wheelTimer=0;pendingZoom=null;wheelZooming=false;
    endWheelPreview();
  }
  function finishZoom() {
    if(!wheelZooming)return;
    const next = pendingZoom;
    if(next)canvasZoom(next.scale,next.point,true);
    cancelZoom();onChange({kind:'canvas',gesture:false});
  }
  function canvasZoom(next, point, interactive = false) {
    scrollFloor=0;
    const wasZooming=wheelZooming;
    if(!interactive)cancelZoom();
    next = viewZoom(next);
    if (next === canvasScale) {if(wasZooming&&!interactive)onChange({kind:'canvas',gesture:false});return;}
    onReadingGesture('zoom-start');
    const metrics=interactive?wheelMetrics:null;
    if(pan){
      if(!wheelPreview&&pan.uiChanged)refreshGripGeometry();
      pan.zoomed=true;point={x:pan.x,y:pan.y};
    }
    if(metrics)metrics.anchor=point;
    if(wheelPreview)syncWheelScroll();
    const box=metrics?.box??viewport.getBoundingClientRect(),scale=ratio();
    const w=metrics?.width??viewport.clientWidth,h=metrics?.height??viewport.clientHeight,width=baseWidth()*widthRatio();
    const center=z=>Math.max(0,(w-width*z)/2);
    const x = point?.x ?? box.left + (viewport.clientLeft + w / 2) * scale;
    const y = point?.y ?? box.top + (viewport.clientTop + h / 2) * scale;
    const oldLeft=viewport.scrollLeft-(gripSpace?.x??0),oldTop=viewport.scrollTop-(gripSpace?.y??0);
    const px = ((x-box.left)/scale + (wheelView?.left??oldLeft) - center(canvasScale))/canvasScale;
    const py = ((y-box.top)/scale + (wheelView?.top??oldTop))/canvasScale;
    if(interactive&&!wheelPreview&&pageHeight>0){
      const view={scale:canvasScale,left:oldLeft,top:oldTop};
      metrics.base={x:viewport.scrollLeft,y:viewport.scrollTop};
      wheelPreview=createCameraSurface(surface,sheet,{start:view,end:view,center,w,h,width,
        height:Math.max(pageHeight,notesHeight,h/canvasScale),base:metrics.base,follow:true});
      viewport.dataset.cameraZoom='wheel';
    }
    canvasScale = next;
    // The sheet has only a centered X offset. Resolve the new anchor directly
    // without measuring a transformed 1,000-card subtree after the style writes.
    const view=pan?gripView(next,box,w):{scale:next,
      left:clamp(center(next)+px*next-(x-box.left)/scale,0,Math.max(0,width*next-w)),
      top:clamp(py*next-(y-box.top)/scale,0,Math.max(0,Math.max(pageHeight,notesHeight)*next-h))};
    if(wheelPreview){
      // Keep the native extent and offsets fixed until release. Only this clipped
      // surface moves, even when the source document is hundreds of screens tall.
      wheelView=view;wheelPreview.update(wheelView);
      sheet.dataset.scale=String(next);onCameraView(wheelView);
    }else{
      placeView(view,!!pan);
    }
    onChange({kind:'canvas',gesture:interactive});
    redrawObject();
    onReadingGesture('zoom-end');
  }
  function softwareZoom(next) {
    scrollFloor=0;
    next = clamp(Number(next) || 1, .65, 1.75); if (next === uiScale) return;
    finishZoom();
    onReadingGesture('zoom-start');
    const top=viewport.scrollTop-(gripSpace?.y??0),left=viewport.scrollLeft-(gripSpace?.x??0);
    uiScale = next;
    document.body.style.zoom = uiScale;
    document.body.style.setProperty('--ui-scale', uiScale);
    document.body.style.width = `${100 / uiScale}vw`;
    document.body.style.height = `${100 / uiScale}dvh`;
    $('#ui-zoom-value').textContent = `${Math.round(uiScale * 100)}%`;
    if(pan){
      pan.zoomed=true;pan.uiChanged=true;
      // CSS zoom can re-round page borders and fractional row heights. Resolve
      // the original point on that page after changing UI scale, once per key.
      refreshGripGeometry();
    }
    placeView(pan?gripView(canvasScale,viewport.getBoundingClientRect(),viewport.clientWidth):{left,top},!!pan);
    onChange({kind:'layout',gesture:false});
    onReadingGesture('zoom-end');
  }
  function beginCamera({canvas=canvasScale,ui=uiScale,resolve,prepare=()=>{},viewLayout}) {
    finishZoom();
    const before=sheet.getBoundingClientRect();
    const anchorBefore=viewLayout?.anchor?.();
    const original={canvas:canvasScale,ui:uiScale,x:viewport.scrollLeft,y:viewport.scrollTop,space:gripSpace};
    gripSpace=null;
    camera={preparing:true,layoutChange:!!viewLayout};
    // Establish the endpoint layout once. FLIP preserves the old PDF rectangle
    // even when software zoom changes the available column width.
    let target;
    const rollback=()=>{
      softwareZoom(original.ui);canvasScale=original.canvas;layout(false);
      try{viewLayout?.rollback();prepare();}finally{camera=null;gripSpace=original.space;layout(false);viewport.scrollTo({left:original.x,top:original.y,behavior:'instant'});}
    };
    try {
      softwareZoom(ui);canvasScale=viewZoom(canvas);layout(false);
      viewLayout?.prepare();prepare();layout(false);target=resolve();
    }catch(error){rollback();throw error;}
    if(!target||!Number.isFinite(target.left)||!Number.isFinite(target.top)){rollback();return null;}
    const box=viewport.getBoundingClientRect(),width=sheet.offsetWidth;
    const end={scale:canvasScale,left:clamp(target.left,0,viewport.scrollWidth-viewport.clientWidth),top:clamp(target.top,0,viewport.scrollHeight-viewport.clientHeight)};
    const changeUI=original.ui!==uiScale;
    const w=viewport.clientWidth,h=viewport.clientHeight;
    const center=s=>Math.max(0,(w-width*s)/2);
    const anchorAfter=viewLayout?.anchor?.(),after=sheet.getBoundingClientRect();
    const anchored=anchorBefore?.width>0&&anchorAfter?.width>0;
    const startScale=anchored?end.scale*anchorBefore.width/anchorAfter.width:
      original.ui===uiScale?original.canvas:before.width/(width*ratio());
    // Layout changes cannot preserve the sheet rectangle: a page can move to
    // another row/side and halve in width. Preserve that same PDF page instead.
    const local=anchored?{x:(anchorAfter.left-after.left)/(ratio()*end.scale),y:(anchorAfter.top-after.top)/(ratio()*end.scale)}:null;
    const start=anchored?{scale:startScale,left:center(startScale)+local.x*startScale-(anchorBefore.left-box.left)/ratio(),
      top:local.y*startScale-(anchorBefore.top-box.top)/ratio()}:
      {scale:startScale,left:center(startScale)-(before.left-box.left)/ratio(),top:(box.top-before.top)/ratio()};
    const nativePan=!viewLayout&&!changeUI&&!original.space&&original.canvas===end.scale;
    const base={x:viewport.scrollLeft,y:viewport.scrollTop};
    // Interpolate the world-space viewport rectangle, not unrelated scrollbar
    // numbers. Its size and centre move together through the same easing curve.
    const world=v=>({x:(v.left-center(v.scale)+w/2)/v.scale,y:(v.top+h/2)/v.scale,z:1/v.scale});
    const a=world(start),b=world(end),mix=(x,y,t)=>x+(y-x)*t;
    // Panning follows the same native scrolling path as right-drag. Zoom uses
    // a 2D transform with a fixed extent, avoiding layout on every scale frame.
    const run=camera={preparing:false,layoutChange:!!viewLayout,current:start};
    if(!nativePan)sheet.style.minHeight=`${Math.max(pageHeight,notesHeight,h/Math.min(startScale,end.scale))}px`;
    const preview=nativePan?null:createCameraSurface(surface,sheet,{start,end,center,w,h,width,height:sheet.offsetHeight,base});
    if(preview){run.preview=preview;viewport.dataset.cameraZoom='true';}
    function viewAt(t){
      if(t===1)return end;
      const scale=1/mix(a.z,b.z,t);
      return {scale,left:mix(a.x,b.x,t)*scale-w/2+center(scale),top:mix(a.y,b.y,t)*scale-h/2};
    }
    function update(t) {
      if(camera!==run)return;
      run.current=viewAt(t);
      const {scale,left,top}=run.current;canvasScale=scale;
      if(nativePan)viewport.scrollTo({left,top,behavior:'instant'});
      else preview.update(run.current);
      sheet.dataset.scale=String(scale);
      onCameraView(run.current);
    }
    function finish(completed=false) {
      if(camera!==run)return;
      const current=run.current;
      const restoreLayout=!completed&&viewLayout&&(current.scale<MIN_VIEW_ZOOM||current.scale>MAX_VIEW_ZOOM);
      const shown=restoreLayout?viewLayout.anchor():null;
      preview?.finish();delete viewport.dataset.cameraZoom;
      // A camera preview can exceed the saved range when window/UI sizes
      // differ. Resolve an interrupted preview in the original layout.
      if(restoreLayout){
        camera={preparing:true,layoutChange:true};
        try{
          softwareZoom(original.ui);canvasScale=original.canvas;layout(false);
          viewLayout.rollback();prepare();layout(false);
          const fresh=viewLayout.anchor();
          if(shown?.width>0&&fresh?.width>0)canvasScale=viewZoom(canvasScale*shown.width/fresh.width);
          camera=null;layout(false);
          const placed=viewLayout.anchor();
          if(placed&&shown)viewport.scrollTo({left:viewport.scrollLeft+(placed.left-shown.left)/ratio(),
            top:viewport.scrollTop+(placed.top-shown.top)/ratio(),behavior:'instant'});
        }finally{camera=null;layout(false);onChange({kind:'canvas',gesture:false});}
        return;
      }
      camera=null;canvasScale=viewZoom(current.scale);
      layout(false);viewport.scrollTo({left:current.left,top:current.top,behavior:'instant'});
      onChange({kind:'canvas',gesture:false});
    }
    update(0);
    return {update,finish,needsWarmup:!!viewLayout||changeUI,zooming:!nativePan};
  }
  const $ = selector => document.querySelector(selector);
  // A leaf overlay owns the drag cursor. Toggling inherited cursor/user-select
  // on the scrollport forced style recalculation across every PDF page.
  const panSurface=document.createElement('div');panSurface.className='pan-surface';
  panSurface.hidden=true;panSurface.setAttribute('aria-hidden','true');document.body.append(panSurface);
  let pan = null, suppressContextMenu = false;
  let objectDrag=null;
  function trackObjectDrag(event, redraw, release) {
    const drag=objectDrag={point:event,id:event.pointerId,redraw,release};
    return ()=>{if(objectDrag===drag)objectDrag=null;};
  }
  function redrawObject(){if(objectDrag)objectDrag.redraw(objectDrag.point);}
  viewport.addEventListener('scroll',redrawObject,{passive:true});
  function endPan(reason='cancel') {
    if (!pan) return;
    // Mouseup can precede the next wheel animation frame. Commit with the
    // grip still present, including a stationary right-button zoom.
    if(wheelZooming)finishZoom();
    panDiagnostics?.end(reason==='release'?'release':'cancel',reason==='release'?undefined:reason.type||reason);
    const pointerId = pan.pointerId, moved=pan.moved;
    suppressContextMenu = pan.moved || pan.zoomed;
    pan = null; viewport.classList.remove('panning');panSurface.hidden=true;
    if (panSurface.hasPointerCapture(pointerId)) panSurface.releasePointerCapture(pointerId);
    if(moved)onReadingGesture('pan-end');
  }
  function captureGrip(element=null) {
    const rect=sheet.getBoundingClientRect(),unit=ratio()*canvasScale;
    pan.worldX=(pan.x-rect.left)/unit;pan.worldY=(pan.y-rect.top)/unit;
    pan.element=element;
    if(element){
      const r=element.getBoundingClientRect();
      if(r.width&&r.height){pan.u=(pan.x-r.left)/r.width;pan.v=(pan.y-r.top)/r.height;}
      else pan.element=null;
    }
  }
  function refreshGripGeometry() {
    if(!pan.element?.isConnected)return;
    const r=pan.element.getBoundingClientRect(),s=sheet.getBoundingClientRect(),unit=ratio()*canvasScale;
    pan.worldX=(r.left+r.width*pan.u-s.left)/unit;
    pan.worldY=(r.top+r.height*pan.v-s.top)/unit;
  }
  function startPan(event,chord=false){
    pan={pointerId:event.pointerId,startX:event.clientX,startY:event.clientY,x:event.clientX,y:event.clientY,
      remainderX:0,remainderY:0,moved:false,zoomed:false,chord};
    captureGrip(event.target.closest?.('.pdf-page,.note-card,.position-link,.image-object'));
    panDiagnostics?.start(viewport,viewport.scrollLeft,viewport.scrollTop,event);
  }
  // Capture before marks, images and card handlers: right drag moves only the view.
  window.addEventListener('pointerdown', event => {
    finishZoom();
    observeInput(event);
    if(viewport.dataset.noteNavigation)return;
    suppressContextMenu = false;
    if (pan || event.button !== 2 || event.buttons !== 2 || event.isPrimary === false) return;
    const canvasOverlay=event.target.closest?.('#selection-popover,#annotation-popover,.highlight-picker,.annotation-table-menu,.card-meta-float,#minimap-panel');
    if (!viewport.contains(event.target) && !canvasOverlay) return;
    event.preventDefault(); event.stopImmediatePropagation();
    startPan(event);
  }, true);
  window.addEventListener('pointermove', event => {
    // A second mouse button does not generate pointerdown. The text layer
    // has no objectDrag, so right dragging used to wait for both releases.
    const rightPress=event.button===2&&(event.buttons&3)===3;
    if(rightPress&&!pan&&!viewport.dataset.noteNavigation&&event.isPrimary!==false&&
       (objectDrag?.id===event.pointerId || event.target.closest?.('.pdf-page')?.closest('[data-tool="select"]'))){
      finishZoom();
      startPan(event,true);
    }
    if(objectDrag?.id===event.pointerId){
      objectDrag.point=event;
      // With chorded buttons the second press and the first release arrive
      // as pointermove. Leave capture on the object until its left release.
      if(event.button===0&&!(event.buttons&1)){
        const drag=objectDrag;
        drag.release(new PointerEvent('pointerup',event));
        if(pan?.chord&&!(event.buttons&2))endPan('release');
      }
    }
    if (!pan || event.pointerId !== pan.pointerId) return;
    if(!pan.chord){event.preventDefault(); event.stopImmediatePropagation();}
    if (!(event.buttons & 2)) { endPan('release'); return; }
    const dx = event.clientX - (pan.moved?pan.x:pan.startX), dy = event.clientY - (pan.moved?pan.y:pan.startY);
    pan.x=event.clientX;pan.y=event.clientY;
    if (!pan.moved && !pan.zoomed && Math.hypot(dx, dy) < 3) return;
    if(!dx&&!dy)return;
    if (!pan.moved) { onReadingGesture('pan-start');pan.moved = true;
      if(!pan.chord){panSurface.hidden=false;panSurface.setPointerCapture(event.pointerId);}
      viewport.classList.add('panning'); }
    // Scroll offsets are in viewport units; canvas zoom must not change drag speed.
    const uiRatio = ratio();
    // Zoom and wheels can change both offsets and limits while the button stays
    // down. Start each delta at the live viewport, carrying only pixel rounding.
    const oldX=viewport.scrollLeft,oldY=viewport.scrollTop;
    if(pan.zoomed){
      const box=wheelMetrics?.box??viewport.getBoundingClientRect();
      const view=gripView(canvasScale,box,wheelMetrics?.width??viewport.clientWidth);
      if(wheelPreview){
        syncWheelScroll();
        wheelView=view;wheelPreview.update(view);onCameraView(view);
        wheelMetrics.anchor={x:pan.x,y:pan.y};
        onChange({kind:'canvas',gesture:true});redrawObject();
      }else placeView(view,true,false);
      panDiagnostics?.move(event,dx,dy,viewport.scrollLeft-oldX,viewport.scrollTop-oldY);
      return;
    }
    const x=oldX-dx/uiRatio+pan.remainderX,y=oldY-dy/uiRatio+pan.remainderY;
    viewport.scrollTo({left:x,top:y,behavior:'instant'});
    const actualX=viewport.scrollLeft,actualY=viewport.scrollTop;
    pan.remainderX=Math.abs(x-actualX)<1/uiRatio?x-actualX:0;
    pan.remainderY=Math.abs(y-actualY)<1/uiRatio?y-actualY:0;
    panDiagnostics?.move(event,dx,dy,actualX-oldX,actualY-oldY);
  }, true);
  for (const type of ['pointerup','pointercancel','lostpointercapture']) window.addEventListener(type, event => {
    if (!pan || event.pointerId !== pan.pointerId) return;
    // The previous owner also gets a lost event when capture transfers to
    // the pan surface. Only loss by the surface itself cancels a plain pan.
    if(type==='lostpointercapture'&&!pan.chord&&event.target!==panSurface&&panSurface.hasPointerCapture(event.pointerId))return;
    if(pan.chord){
      if(type==='lostpointercapture'&&event.buttons&2)return;
      endPan(type==='pointerup'?'release':type);return;
    }
    event.preventDefault(); event.stopImmediatePropagation(); endPan(type==='pointerup'?'release':type);
  }, true);
  window.addEventListener('contextmenu', event => {
    if (event.button !== 2 || !(pan?.moved || pan?.zoomed || suppressContextMenu)) return;
    event.preventDefault(); event.stopImmediatePropagation(); suppressContextMenu = false;
  }, true);
  window.addEventListener('blur', endPan);
  window.addEventListener('blur',finishZoom);
  window.addEventListener('resize', endPan);
  window.addEventListener('resize',finishZoom);
  document.addEventListener('visibilitychange', () => { if (document.hidden) endPan('hidden'); });
  window.addEventListener('keydown', event => {
    if (pan && event.key === 'Escape') endPan('escape');
  }, true);
  window.addEventListener('wheel', event => {
    observeInput(event);
    if(viewport.dataset.noteNavigation)return;
    const modified=event.ctrlKey||event.metaKey;
    const handoff=wheelZooming&&!modified&&viewport.contains(event.target)&&
      !event.target.closest?.('.card-scroll,.rich-editor,.leafnote-flowchart,.table-scroll,table,pre');
    if(!modified)finishZoom();
    if(!modified && (pan||objectDrag||handoff)){
      // A captured right drag lives on a fixed overlay outside the scrollport.
      // Consume this wheel once, in the committed viewport coordinate system.
      event.preventDefault();event.stopImmediatePropagation();onReadingGesture('wheel');
      const factor=(event.deltaMode===1?16:1)/ratio(),horizontal=event.shiftKey&&!event.deltaX;
      viewport.scrollBy({left:(horizontal?event.deltaY:event.deltaX)*(event.deltaMode===2?viewport.clientWidth:factor),
        top:(horizontal?0:event.deltaY)*(event.deltaMode===2?viewport.clientHeight:factor),behavior:'instant'});
      // Ordinary wheel scrolling deliberately picks up a different point.
      if(pan)captureGrip();
      return;
    }
    if (event.ctrlKey || event.metaKey) {
      event.preventDefault();
      if(!wheelZooming)onChange({kind:'zoom-start',gesture:true});
      wheelMetrics??={box:viewport.getBoundingClientRect(),width:viewport.clientWidth,height:viewport.clientHeight};
      const {box,height}=wheelMetrics;
      const inside = event.clientX >= box.left && event.clientX < box.right && event.clientY >= box.top && event.clientY < box.bottom;
      const unit=event.deltaMode===1?16:event.deltaMode===2?height:1;
      const base=pendingZoom?.scale??canvasScale;
      // Start within the usual 8–400% range. When a layout switch put the
      // view outside it, wheel back smoothly without jumping to the limit.
      const scale=clamp(base*Math.exp(-event.deltaY*unit*.002),base<.08?MIN_VIEW_ZOOM:.08,base>4?MAX_VIEW_ZOOM:4);
      pendingZoom={scale,point:inside?{x:event.clientX,y:event.clientY}:undefined};
      wheelZooming=true;
      const flush=()=>{wheelFrame=0;const next=pendingZoom;pendingZoom=null;if(next)canvasZoom(next.scale,next.point,true);};
      if(!wheelFrame)wheelFrame=requestAnimationFrame(flush);
      clearTimeout(wheelTimer);
      wheelTimer=setTimeout(()=>{if(wheelFrame)cancelAnimationFrame(wheelFrame);flush();wheelZooming=false;endWheelPreview();onChange({kind:'canvas',gesture:false});},180);
    } else if (event.target.closest?.('.card-meta-float')) {
      const unit=event.deltaMode===1?16:event.deltaMode===2?viewport.clientHeight*ratio():1;
      onReadingGesture('wheel');event.preventDefault();
      viewport.scrollBy((event.deltaX||(event.shiftKey?event.deltaY:0))*unit/ratio(),
        event.shiftKey?0:event.deltaY*unit/ratio());
    } else if (viewport.contains(event.target) && (event.shiftKey || Math.abs(event.deltaX) > Math.abs(event.deltaY))) {
      const delta = event.shiftKey ? (event.deltaX || event.deltaY) : event.deltaX;
      if (!delta) return;
      // Wheel deltas are screen distances; scrollLeft uses each element's own
      // unzoomed units. Walk outward so one event moves only one surface.
      for (let element = event.target; element && element !== viewport; element = element.parentElement) {
        if (!element.matches?.('.leafnote-flowchart,.table-scroll,table,pre[data-leafnote-flowchart]') || !element.closest('.note-card,#annotation-composer')) continue;
        const overflow = getComputedStyle(element).overflowX;
        const max = element.scrollWidth - element.clientWidth;
        if (!['auto','scroll','overlay'].includes(overflow) || max <= 0 || (delta > 0 ? element.scrollLeft >= max - .5 : element.scrollLeft <= .5)) continue;
        const scale = element.getBoundingClientRect().width / element.offsetWidth || 1;
        const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? element.clientWidth * scale : 1;
        const before=element.scrollLeft;
        event.preventDefault(); element.scrollLeft += delta * unit / scale;
        // Fractional CSS zoom can expose a rounded scrollWidth maximum beyond
        // the real native endpoint. An unchanged inner surface must hand off.
        if(element.scrollLeft!==before)return;
      }
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? viewport.clientWidth * ratio() : 1;
      onReadingGesture('wheel');
      event.preventDefault(); viewport.scrollLeft += delta * unit / ratio();
    } else if(viewport.contains(event.target) && (event.deltaX || event.deltaY)) {
      // The browser performs vertical scrolling after dispatch. Capture the
      // start now; history only commits if the shared viewport actually moves.
      onReadingGesture('wheel');
    }
  }, {passive:false, capture:true});
  // Capture so the rich editor cannot swallow software-zoom shortcuts.
  window.addEventListener('keydown', event => {
    observeInput(event);
    if(viewport.dataset.noteNavigation)return;
    if (!(event.ctrlKey || event.metaKey) || !['+','=','-','0'].includes(event.key)) return;
    event.preventDefault(); event.stopImmediatePropagation();
    softwareZoom(event.key === '0' ? 1 : uiScale * (event.key === '-' ? 1/1.1 : 1.1));
  }, true);
  const observer=new ResizeObserver(()=>{
    if(wheelMetrics&&(viewport.clientWidth!==wheelMetrics.width||viewport.clientHeight!==wheelMetrics.height))finishZoom();
    layout();
  });
  observer.observe(viewport);
  window.addEventListener('touchstart',observeInput,{capture:true,passive:true});
  layout();
  function setSideLayout(columnRatio = 0) {
    sideColumnRatio=Number.isFinite(columnRatio)&&columnRatio>0?columnRatio:0;
    sheet.toggleAttribute('data-translation-side',sideColumnRatio>0);
    layout(false);
  }
  function readingMode(mode,notify=true) {scrollFloor=0;sheet.dataset.readingMode=mode;root.dataset.readingMode=mode;layout(notify);}
  function restoreDocumentScale(mode,scale) {
    cancelZoom();
    gripSpace=null;
    canvasScale=viewZoom(scale);
    readingMode(mode,false);
  }
  function preserveScroll(action) {
    const x=viewport.scrollLeft,y=viewport.scrollTop;
    // Removing a tall editor near the document end must not clamp the viewport.
    scrollFloor=Math.max(scrollFloor,y+viewport.clientHeight);
    try{return action();}finally{layout(false);viewport.scrollTo({left:x,top:y,behavior:'instant'});}
  }
  viewport.addEventListener('scroll',()=>{
    if(syncWheelScroll()){wheelPreview.update(wheelView);onCameraView(wheelView);}
    if(gripSpace&&!pan&&!wheelPreview&&!camera){
      const left=viewport.scrollLeft-gripSpace.x,top=viewport.scrollTop-gripSpace.y;
      if(left>=0&&top>=0&&left<=Math.max(0,baseWidth()*widthRatio()*canvasScale-viewport.clientWidth)&&
         top<=Math.max(0,Math.max(pageHeight,notesHeight)*canvasScale-viewport.clientHeight))placeView({left,top},false);
    }
    if(!scrollFloor||viewport.dataset.noteNavigation)return;
    const bottom=viewport.scrollTop+viewport.clientHeight;
    if(bottom<scrollFloor-1){scrollFloor=bottom<=Math.max(pageHeight,notesHeight)*canvasScale?0:bottom;layout(false);}
  },{passive:true});
  function resetScrollFloor(){scrollFloor=0;gripSpace=null;layout(false);}
  // Exact position links can align a point near the last page to the top.
  // Retain this view-only floor until the user scrolls back into real content.
  function reserveScrollTarget(top){scrollFloor=Math.max(scrollFloor,Math.ceil(Math.max(0,top)+viewport.clientHeight)+2);layout(false);}
  function contentHeight(value){notesHeight=Math.max(0,value||0);layout(false);}
  function documentHeight(value){
    pageHeight=Math.max(0,value||0);layout(false);
    if(pan?.uiChanged&&!wheelPreview){
      refreshGripGeometry();
      placeView(gripView(canvasScale,viewport.getBoundingClientRect(),viewport.clientWidth),true,false);
    }
  }
  function measureViewportWidth({pinned=false,view}={}) {
    return view ? referenceFor(view, pinned).paperWidth * 2 : baseWidth();
  }
  function setReference(view,pinned) { reference=referenceFor(view,pinned);layout(false); }
  return {viewport, sheet, extent, trackObjectDrag, readingMode, restoreDocumentScale, setSideLayout, afterUserInput, canvasZoom, softwareZoom, beginCamera, endWindowResize, contentHeight, documentHeight, preserveScroll, resetScrollFloor, reserveScrollTarget, cancelPan:endPan, cancelZoom, finishZoom, measureViewportWidth, setReference, get layoutReference(){return reference;}, get baseWidth(){return baseWidth();}, get fitZoom(){return viewZoom(viewport.clientWidth/(baseWidth()*widthRatio()));}, get sideColumnWidth(){return baseWidth()*sideColumnRatio;}, get zoomAnchor(){return wheelMetrics?.anchor;}, get cameraRasterScale(){return camera?.preview?.rasterScale;}, get cameraSweeping(){return !!camera?.preview?.sweeping;}, get cameraBounds(){return camera?.preview?.bounds;}, get cameraActive(){return !!camera;}, get cameraPreparing(){return !!camera?.preparing;}, get cameraLayoutChange(){return !!camera?.layoutChange;}, get canvasScale(){return canvasScale;}, get uiScale(){return uiScale;}, ratio, layout};
}
