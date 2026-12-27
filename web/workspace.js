import {viewTurns,setViewTurns,readingBounds,readingPointer,screenEdge,toReading} from './view-rotation.js';
import {createCameraSurface} from './camera-surface.js';
import {readResizeMotion} from './resize-motion.js';
import {createResizeTravel} from './edge-resize.js';
import {displayCompensation, layoutReference} from './layout-reference.js';

const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
// A spread column is half as wide as a single column. Both wheel endpoints
// must have a representable equivalent in the other layout and in saved views.
export const MIN_VIEW_ZOOM = .04, MAX_VIEW_ZOOM = 8;
export function cleanGridMetrics(width, columns, tight) {
  const gap=tight?0:Math.min(6,width/(8*columns));
  const slot=(width-(columns-1)*gap)/columns;
  return {gap,min:.08+.42*(columns-1)/15,max:width/(slot*((columns+2)/12))};
}

/** One scroll surface and one scale for both document columns. */
export function createWorkspace(root, {onChange = () => {}, onReadingGesture = () => {}, onCameraView = () => {}, panDiagnostics} = {}) {
  const reading = root.querySelector('.reading-pane'), notes = root.querySelector('.notes-pane');
  const viewport = document.createElement('div'); viewport.id = 'canvas-viewport'; viewport.tabIndex = -1;
  viewport.setAttribute('aria-label', 'PDF 与批注共同画布');
  const sheet = document.createElement('div'); sheet.id = 'canvas-sheet';
  const extent = document.createElement('div'); extent.id = 'canvas-extent';
  const surface = document.createElement('div'); surface.id = 'canvas-camera-surface';
  const paperLayer=document.createElement('div'), notesLayer=document.createElement('div');
  paperLayer.className='canvas-paper-layer';notesLayer.className='canvas-notes-layer';
  paperLayer.append(reading);notesLayer.append(notes);sheet.append(paperLayer,notesLayer); surface.append(sheet); extent.append(surface); viewport.append(extent); root.prepend(viewport);
  let canvasScale = 1, uiScale = 1, notesHeight = 0, pageHeight = 0, scrollFloor = 0;
  let wheelFrame = 0, wheelTimer = 0, pendingZoom = null, wheelZooming = false;
  let camera = null, wheelPreview = null, wheelView = null, wheelMetrics = null;
  // Extra scroll space only when a held zoom would push the grip past a
  // native scroll limit. Keep the settled frame unchanged on button release.
  let gripSpace = null;
  const area = root.parentElement;
  let reference = layoutReference(), density = displayCompensation(window.devicePixelRatio);
  // Keep the 150% paper reference on the drawing surface. Sibling panels
  // use the same Windows and software scaling as the toolbar.
  viewport.style.zoom = density;
  function updateDensity() {
    const next = displayCompensation(window.devicePixelRatio);
    if (density === next) return;
    finishZoom();
    const left = viewport.scrollLeft, top = viewport.scrollTop;
    endPan(); density = next; viewport.style.zoom = density;sizeRotation();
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
  let gridWidth=1, floatingMapSide='right', floatingMapWidth=0;
  const cleanGrid=()=>sheet.hasAttribute('data-clean-columns')&&!sideColumnRatio;
  const gridMetrics=()=>cleanGrid()?cleanGridMetrics(gridWidth,Number(sheet.dataset.cleanColumns),sheet.hasAttribute('data-clean-tight')):null;
  function viewZoom(value){
    const range=gridMetrics();
    return clamp(Number(value)||1,range?.min??MIN_VIEW_ZOOM,range?.max??MAX_VIEW_ZOOM);
  }
  function logicalWidth(){
    if(cleanGrid())return gridWidth;
    const clean=sheet.hasAttribute('data-clean-reading'),base=baseWidth();
    if(sideColumnRatio)return base*sideColumnRatio*(clean?2:3);
    return clean?base/2:base;
  }
  function sheetLeft(viewWidth,scaledWidth){
    const room=viewWidth-scaledWidth;
    if(room<=0)return 0;
    if(!cleanGrid())return room/2;
    const inset=viewWidth-gridWidth;
    return clamp((room+(floatingMapSide==='left'?inset:-inset))/2,0,room);
  }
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
  function setSheetHeight(height){
    sheet.style.height=height*canvasScale+'px';
    paperLayer.style.height=notesLayer.style.height=height+'px';
  }
  function showCanvasScale(scale) {
    sheet.dataset.scale = String(scale);
    if (cleanGrid()) sheet.style.setProperty('--grid-label-zoom', String(scale));
  }
  function sizeScrollExtent(width,gutter,sheetWidth,contentHeight) {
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
  }
  function layout(notify = true) {
    // A camera flight owns the surface matrix. Observer/content callbacks must
    // not restart page layout between its controlled animation frames.
    if((camera && !camera.preparing)||wheelPreview)return;
    // Read the viewport once before style writes; interleaving them forced a
    // whole-document layout for each individual wheel event.
    const width=viewport.clientWidth,height=viewport.clientHeight,gutter=viewport.offsetWidth-width;
    // Keep a fitted grid at its unrotated paper scale across quarter turns.
    const gridReference=viewTurns()%2?viewport.offsetHeight-gutter:width;
    gridWidth=Math.max(1,gridReference-floatingMapWidth/density);
    if(cleanGrid())canvasScale=viewZoom(canvasScale);
    const sheetWidth=logicalWidth();
    sheet.style.width = `${sheetWidth*canvasScale}px`;
    for(const layer of [paperLayer,notesLayer])layer.style.width=sheetWidth+'px';
    const contentHeight=Math.max(pageHeight,notesHeight,height/canvasScale,scrollFloor/canvasScale);
    setSheetHeight(contentHeight);
    sizeScrollExtent(width,gutter,sheetWidth,contentHeight);
    const originX=gripSpace?.x??0,originY=gripSpace?.y??0;
    // Paint PDF bitmaps directly at their final scale. Controls keep their
    // saved typesetting grid and share one stacking order with images and lines.
    paperLayer.style.zoom=String(canvasScale);
    notesLayer.style.transform=`scale(${canvasScale})`;
    sheet.style.left = `${sheetLeft(width,sheetWidth*canvasScale)+originX}px`;
    sheet.style.top = `${originY}px`;
    if(sheet.dataset.translationMode)sheet.style.setProperty('--translation-dot',`${8/(ratio()*canvasScale)}px`);
    showCanvasScale(canvasScale);
    if(document.body.dataset.uiScale!==String(uiScale))document.body.dataset.uiScale = String(uiScale);
    if(notify)onChange({kind:'layout',gesture:wheelZooming});
  }
  // Resizing only changes the scrollport and its centering. The sheet stays painted.
  // Rotate the native scrollport, so scrollTop is always progress through the book.
  // Chromium keeps the page tree, text selection, tile cache and camera in their reading axes.
  function sizeRotation() {
    const q=viewTurns();
    if(!q){viewport.style.removeProperty('width');viewport.style.removeProperty('height');return;}
    const w=root.clientWidth/density,h=root.clientHeight/density;
    viewport.style.width=(q%2?h:w)+'px';viewport.style.height=(q%2?w:h)+'px';
  }
  let rotationSize;
  function rotateView(q, preserveCenter=true) {
    if(q===viewTurns())return;
    finishZoom();endPan();
    const rect=readingBounds(sheet),v=readingBounds(viewport),unit=ratio();
    const x=(v.left+v.width/2-rect.left)/unit,y=(v.top+v.height/2-rect.top)/unit;
    setViewTurns(q);viewport.dataset.turn=String(viewTurns());
    sizeRotation();layout(false);
    rotationSize=[viewport.clientWidth,viewport.clientHeight];
    if(preserveCenter){
      const target=readingBounds(sheet),visible=readingBounds(viewport);
      viewport.scrollBy({left:(target.left-visible.left-visible.width/2)/unit+x,
        top:(target.top-visible.top-visible.height/2)/unit+y,behavior:'instant'});
    }
  }
  new ResizeObserver(()=>{if(viewTurns())sizeRotation();}).observe(root);
  function endWindowResize() {scrollFloor=0;layout(false);}
  function gripView(scale, box, w) {
    const center=sheetLeft(w,logicalWidth()*scale);
    return {scale,left:center+pan.worldX*scale-(pan.x-box.left)/ratio()+viewport.clientLeft,
      top:pan.worldY*scale-(pan.y-box.top)/ratio()+viewport.clientTop};
  }
  function placeView(view, keepGrip, relayout=true) {
    const {left,top}=view;
    let space=null;
    if(keepGrip){
      const w=viewport.clientWidth,h=viewport.clientHeight;
      const maxX=Math.max(0,logicalWidth()*canvasScale-w);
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
    if(wheelPreview){
      const {width,height,gutter}=wheelMetrics;
      sizeScrollExtent(width,gutter,logicalWidth(),Math.max(pageHeight,notesHeight,height/canvasScale));
    }else if(relayout||changed)layout(false);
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
    const left=clamp(wheelView.left+x-base.x,0,Math.max(0,logicalWidth()*canvasScale-wheelMetrics.width));
    const top=clamp(wheelView.top+y-base.y,0,Math.max(0,Math.max(pageHeight,notesHeight)*canvasScale-wheelMetrics.height));
    base.x=x;base.y=y;
    wheelView={scale:canvasScale,left,top};
    return true;
  }
  function placeWheelView(view) {
    // Keep the scrollbar in the displayed scale on every zoom frame. A native
    // wheel transaction can then only start from the displayed page.
    placeView(view,!!pan);
    wheelMetrics.base.x=viewport.scrollLeft;
    wheelMetrics.base.y=viewport.scrollTop;
    wheelView=view;wheelPreview.update(view);onCameraView(view);
  }
  function endWheelPreview() {
    if(!wheelPreview){wheelMetrics=null;return;}
    const held=pan?.zoomed?wheelView:null;
    wheelPreview.finish();wheelPreview=null;wheelView=null;wheelMetrics=null;delete viewport.dataset.cameraZoom;
    if(held)placeView(held,true);else layout(false);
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
    const box=metrics?.box??readingBounds(viewport),scale=ratio();
    const w=metrics?.width??viewport.clientWidth,h=metrics?.height??viewport.clientHeight,width=logicalWidth();
    const center=z=>sheetLeft(w,width*z);
    const x = point?.x ?? box.left + (viewport.clientLeft + w / 2) * scale;
    const y = point?.y ?? box.top + (viewport.clientTop + h / 2) * scale;
    const oldLeft=viewport.scrollLeft-(gripSpace?.x??0),oldTop=viewport.scrollTop-(gripSpace?.y??0);
    const px = ((x-box.left)/scale + (wheelView?.left??oldLeft) - center(canvasScale))/canvasScale;
    const py = ((y-box.top)/scale + (wheelView?.top??oldTop))/canvasScale;
    if(interactive&&!wheelPreview&&pageHeight>0){
      const view={scale:canvasScale,left:oldLeft,top:oldTop};
      metrics.base={x:viewport.scrollLeft,y:viewport.scrollTop};
      wheelPreview=createCameraSurface(surface,sheet,{layoutScale:canvasScale,start:view,end:view,center,w,h,width,
        height:Math.max(pageHeight,notesHeight,h/canvasScale),base:metrics.base,follow:true,scrollport:metrics});
      viewport.dataset.cameraZoom='wheel';
    }
    canvasScale = next;
    // The sheet has only a centered X offset. Resolve the new anchor directly
    // without measuring a transformed 1,000-card subtree after the style writes.
    const view=pan?gripView(next,box,w):{scale:next,
      left:clamp(center(next)+px*next-(x-box.left)/scale,0,Math.max(0,width*next-w)),
      top:clamp(py*next-(y-box.top)/scale,0,Math.max(0,Math.max(pageHeight,notesHeight)*next-h))};
    if(wheelPreview){
      placeWheelView(view);
      showCanvasScale(next);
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
    placeView(pan?gripView(canvasScale,readingBounds(viewport),viewport.clientWidth):{left,top},!!pan);
    onChange({kind:'layout',gesture:false});
    onReadingGesture('zoom-end');
  }
  function beginCamera({canvas=canvasScale,ui=uiScale,resolve,prepare=()=>{},viewLayout}) {
    finishZoom();
    const before=readingBounds(sheet);
    const anchorBefore=viewLayout?.anchor?.();
    const original={canvas:canvasScale,ui:uiScale,x:viewport.scrollLeft,y:viewport.scrollTop,space:gripSpace};
    gripSpace=null;
    camera={preparing:true,layoutChange:!!viewLayout};
    // Establish the endpoint layout once. FLIP preserves the old PDF rectangle
    // even when software zoom changes the available column width.
    let target;
    const rollback=()=>{
      softwareZoom(original.ui);
      try{viewLayout?.rollback();canvasScale=original.canvas;layout(false);prepare();}finally{camera=null;gripSpace=original.space;layout(false);viewport.scrollTo({left:original.x,top:original.y,behavior:'instant'});}
    };
    try {
      softwareZoom(ui);
      viewLayout?.prepare();
      canvasScale=viewZoom(canvas);layout(false);prepare();layout(false);target=resolve();
    }catch(error){rollback();throw error;}
    if(!target||!Number.isFinite(target.left)||!Number.isFinite(target.top)){rollback();return null;}
    const box=readingBounds(viewport),width=notesLayer.offsetWidth;
    const end={scale:canvasScale,left:clamp(target.left,0,viewport.scrollWidth-viewport.clientWidth),top:clamp(target.top,0,viewport.scrollHeight-viewport.clientHeight)};
    const changeUI=original.ui!==uiScale;
    const w=viewport.clientWidth,h=viewport.clientHeight;
    const center=s=>sheetLeft(w,width*s);
    const anchorAfter=viewLayout?.anchor?.(),after=readingBounds(sheet);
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
    if(!nativePan)setSheetHeight(Math.max(pageHeight,notesHeight,h/Math.min(startScale,end.scale)));
    const preview=nativePan?null:createCameraSurface(surface,sheet,{layoutScale:canvasScale,start,end,center,w,h,width,height:notesLayer.offsetHeight,base});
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
      showCanvasScale(scale);
      onCameraView(run.current);
    }
    function finish(completed=false) {
      if(camera!==run)return;
      const current=run.current;
      const restoreLayout=!completed&&viewLayout&&(current.scale!==viewZoom(current.scale));
      const shown=restoreLayout?viewLayout.anchor():null;
      preview?.finish();delete viewport.dataset.cameraZoom;
      // A camera preview can exceed the saved range when window/UI sizes
      // differ. Resolve an interrupted preview in the original layout.
      if(restoreLayout){
        camera={preparing:true,layoutChange:true};
        try{
          softwareZoom(original.ui);viewLayout.rollback();
          canvasScale=original.canvas;layout(false);prepare();layout(false);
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
  function trackObjectDrag(event, redraw, release, direction='') {
    const drag=objectDrag={point:event,id:event.pointerId,redraw,release};
    drag.travel=direction?createResizeTravel(event,direction):null;
    drag.motion=direction?readResizeMotion(event,screenEdge(direction),(dx,dy)=>{
      if(objectDrag!==drag)return;
      const motion=toReading(dx,dy);
      drag.travel.addScreenMotion(motion.x,motion.y,ratio()*canvasScale);
      redraw(drag.point);
    }):null;
    const untrack=()=>{drag.motion?.close();if(objectDrag===drag)objectDrag=null;};
    untrack.travel=drag.travel;return untrack;
  }
  function redrawObject(){if(objectDrag)objectDrag.redraw(objectDrag.point);}
  viewport.addEventListener('scroll',redrawObject,{passive:true});
  function endPan(reason='cancel',release=null) {
    if (!pan) return;
    // Mouseup can precede the next wheel animation frame. Commit with the
    // grip still present, including a stationary right-button zoom.
    if(wheelZooming)finishZoom();
    panDiagnostics?.end(reason==='release'?'release':'cancel',reason==='release'?undefined:reason.type||reason);
    const pointerId = pan.pointerId, moved=pan.moved;
    const early=pan.earlyContext;
    const displaced=release&&Math.hypot(release.clientX-pan.pressX,release.clientY-pan.pressY)>=3;
    suppressContextMenu = reason!=='release'||pan.moved||pan.zoomed||pan.chord||!!displaced;
    pan = null; viewport.classList.remove('panning');panSurface.hidden=true;
    if (panSurface.hasPointerCapture(pointerId)) panSurface.releasePointerCapture(pointerId);
    if(moved)onReadingGesture('pan-end');
    if(early && release && !suppressContextMenu && early.target.isConnected){
      // Some Linux hosts request the menu at button-down. Only a completed,
      // stationary right-click may replay it, on the original hit target.
      early.target.dispatchEvent(new MouseEvent('contextmenu',early));
      suppressContextMenu=true;
    }
  }
  function captureGrip(element=null) {
    const rect=readingBounds(sheet),unit=ratio()*canvasScale;
    pan.worldX=(pan.x-rect.left)/unit;pan.worldY=(pan.y-rect.top)/unit;
    pan.element=element;
    if(element){
      const r=readingBounds(element);
      if(r.width&&r.height){pan.u=(pan.x-r.left)/r.width;pan.v=(pan.y-r.top)/r.height;}
      else pan.element=null;
    }
  }
  function refreshGripGeometry() {
    if(!pan.element?.isConnected)return;
    const r=readingBounds(pan.element),s=readingBounds(sheet),unit=ratio()*canvasScale;
    pan.worldX=(r.left+r.width*pan.u-s.left)/unit;
    pan.worldY=(r.top+r.height*pan.v-s.top)/unit;
  }
  function startPan(event,chord=false){
    const {clientX:x,clientY:y}=readingPointer(event);
    pan={pointerId:event.pointerId,startX:x,startY:y,x,y,pressX:event.clientX,pressY:event.clientY,
      remainderX:0,remainderY:0,moved:false,zoomed:false,chord};
    captureGrip(chord&&objectDrag?null:event.target.closest?.('.pdf-page,.note-card,.position-link,.image-object'));
    panDiagnostics?.start(viewport,viewport.scrollLeft,viewport.scrollTop,event);
  }
  // Capture before marks, images and card handlers: right drag moves only the view.
  window.addEventListener('pointerdown', event => {
    finishZoom();
    observeInput(event);
    if(viewport.dataset.noteNavigation)return;
    suppressContextMenu = false;
    if (pan || event.button !== 2 || event.buttons !== 2 || event.isPrimary === false) return;
    const canvasOverlay=event.target.closest?.('#selection-popover,#annotation-popover,.highlight-picker,.annotation-table-menu,#minimap-panel');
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
      objectDrag.travel?.observe(event);
      if(pan?.chord && event.button===2 && event.buttons===1)objectDrag.rightReleaseTarget=event.target;
      if(objectDrag.recaptureTarget && !objectDrag.recaptureTarget.contains(event.target) && (event.buttons&1))redrawObject();
      // With chorded buttons the second press and the first release arrive
      // as pointermove. Leave capture on the object until its left release.
      if(event.button===0&&!(event.buttons&1)){
        const drag=objectDrag;
        finishZoom();
        const up=new PointerEvent('pointerup',event),finish=()=>{if(objectDrag===drag)drag.release(up);};
        if(!drag.motion?.drain(finish))finish();
        if(pan?.chord&&!(event.buttons&2))endPan('release');
      }
    }
    if (!pan || event.pointerId !== pan.pointerId) return;
    if(!pan.chord){event.preventDefault(); event.stopImmediatePropagation();}
    if (!(event.buttons & 2)) { endPan('release'); return; }
    const {clientX,clientY}=readingPointer(event);
    const dx=clientX-(pan.moved?pan.x:pan.startX), dy=clientY-(pan.moved?pan.y:pan.startY);
    pan.x=clientX;pan.y=clientY;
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
      const box=wheelMetrics?.box??readingBounds(viewport);
      const view=gripView(canvasScale,box,wheelMetrics?.width??viewport.clientWidth);
      if(wheelPreview){
        syncWheelScroll();
        placeWheelView(view);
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
    const drag=objectDrag;
    if(drag?.id===event.pointerId){
      if(type==='lostpointercapture'&&drag.motion?.releasing){event.stopImmediatePropagation();return;}
      if(type==='pointerup'){
        finishZoom();
        if(drag.motion?.drain(()=>{if(objectDrag===drag)drag.release(event);})){
          if(pan?.chord)endPan('release');
          event.stopImmediatePropagation();return;
        }
      }
      // Chromium can drop mouse capture after the right release even though
      // the left gesture is still live. Its next event may already be left-up.
      if(type==='lostpointercapture' && event.target.isConnected &&
         (event.target===drag.rightReleaseTarget || event.target===drag.recaptureTarget)){
        const reacquire=event.target===drag.rightReleaseTarget && (event.buttons&1);
        drag.rightReleaseTarget=null;drag.recaptureTarget=event.target;
        if(reacquire)event.target.setPointerCapture(event.pointerId);
        event.stopImmediatePropagation();return;
      }
      if(drag.recaptureTarget && !drag.recaptureTarget.contains(event.target)){
        if(type==='pointerup')drag.release(event);
        else if(type==='pointercancel')drag.recaptureTarget.dispatchEvent(new PointerEvent('pointercancel',event));
      }
    }
    if (!pan || event.pointerId !== pan.pointerId) return;
    // The previous owner also gets a lost event when capture transfers to
    // the pan surface. Only loss by the surface itself cancels a plain pan.
    if(type==='lostpointercapture'&&!pan.chord&&event.target!==panSurface&&panSurface.hasPointerCapture(event.pointerId))return;
    if(pan.chord){
      if(type==='lostpointercapture'&&event.buttons&2)return;
      endPan(type==='pointerup'?'release':type);return;
    }
    event.preventDefault(); event.stopImmediatePropagation(); endPan(type==='pointerup'?'release':type,event);
  }, true);
  window.addEventListener('contextmenu', event => {
    if (event.button !== 2) return;
    if(pan){
      event.preventDefault();event.stopImmediatePropagation();
      if(!pan.chord&&!pan.moved&&!pan.zoomed)pan.earlyContext=event;
      return;
    }
    if (!suppressContextMenu) return;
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
      if(!wheelZooming){
        // End any smooth scroll aimed at coordinates from the previous scale.
        viewport.scrollTo({left:viewport.scrollLeft,top:viewport.scrollTop,behavior:'instant'});
        onChange({kind:'zoom-start',gesture:true});
        const width=viewport.clientWidth;
        wheelMetrics={box:readingBounds(viewport),width,height:viewport.clientHeight,outerHeight:viewport.offsetHeight,gutter:viewport.offsetWidth-width};
      }
      const {box,height}=wheelMetrics;
      const {clientX:x,clientY:y}=readingPointer(event);
      const inside = x >= box.left && x < box.right && y >= box.top && y < box.bottom;
      const unit=event.deltaMode===1?16:event.deltaMode===2?height:1;
      const base=pendingZoom?.scale??canvasScale;
      // Start within the usual 8–400% range. When a layout switch put the
      // view outside it, wheel back smoothly without jumping to the limit.
      const range=gridMetrics();
      const scale=clamp(base*Math.exp(-event.deltaY*unit*.002),range?.min??(base<.08?MIN_VIEW_ZOOM:.08),range?.max??(base>4?MAX_VIEW_ZOOM:4));
      pendingZoom={scale,point:inside?{x,y}:undefined};
      wheelZooming=true;
      const flush=()=>{wheelFrame=0;const next=pendingZoom;pendingZoom=null;if(next)canvasZoom(next.scale,next.point,true);};
      if(!wheelFrame)wheelFrame=requestAnimationFrame(flush);
      clearTimeout(wheelTimer);
      wheelTimer=setTimeout(()=>{if(wheelFrame)cancelAnimationFrame(wheelFrame);flush();wheelZooming=false;endWheelPreview();onChange({kind:'canvas',gesture:false});},180);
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
        const scale = readingBounds(element).width / element.offsetWidth || 1;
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
    if(rotationSize){
      const [w,h]=rotationSize;rotationSize=null;
      if(viewport.clientWidth===w&&viewport.clientHeight===h)return;
    }
    if(wheelMetrics){
      // The sheet can cross the horizontal-scrollbar threshold on every notch.
      // Its track changes the available height but leaves the zoom origin and
      // the scrollport frame in place. Keep the same clipped camera and anchor.
      if(viewport.clientWidth===wheelMetrics.width&&viewport.offsetHeight===wheelMetrics.outerHeight){
        if(wheelMetrics.height!==viewport.clientHeight){
          wheelMetrics.height=viewport.clientHeight;
          if(wheelPreview)wheelPreview.update(wheelView);
        }
        return;
      }
      finishZoom();
    }
    layout();
  });
  observer.observe(viewport);
  window.addEventListener('touchstart',observeInput,{capture:true,passive:true});
  layout();
  function setSideLayout(columnRatio = 0) {
    const wasGrid=cleanGrid();
    sideColumnRatio=Number.isFinite(columnRatio)&&columnRatio>0?columnRatio:0;
    if(wasGrid&&!cleanGrid())canvasScale=viewZoom(canvasScale);
    sheet.toggleAttribute('data-translation-side',sideColumnRatio>0);
    layout(false);
  }
  function setCleanLayout(enabled,columns,tight=false){
    sheet.toggleAttribute('data-clean-tight',!!tight);
    sheet.toggleAttribute('data-clean-reading',enabled);
    if(enabled&&columns)sheet.dataset.cleanColumns=String(columns);
    else delete sheet.dataset.cleanColumns;
    scrollFloor=0;layout(false);
  }
  function setFloatingMap(side,width){
    if(floatingMapSide===side&&floatingMapWidth===width)return;
    floatingMapSide=side;floatingMapWidth=width;
    if(cleanGrid())layout(false);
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
      if(left>=0&&top>=0&&left<=Math.max(0,logicalWidth()*canvasScale-viewport.clientWidth)&&
         top<=Math.max(0,Math.max(pageHeight,notesHeight)*canvasScale-viewport.clientHeight))placeView({left,top},false);
    }
    if(!scrollFloor||viewport.dataset.noteNavigation)return;
    const bottom=viewport.scrollTop+viewport.clientHeight;
    if(bottom<scrollFloor-1){scrollFloor=bottom<=Math.max(pageHeight,notesHeight)*canvasScale?0:bottom;layout(false);}
  },{passive:true});
  // Exact position links can align a point near the last page to the top.
  // Retain this view-only floor until the user scrolls back into real content.
  function reserveScrollTarget(top){scrollFloor=Math.max(scrollFloor,Math.ceil(Math.max(0,top)+viewport.clientHeight)+2);layout(false);}
  function contentHeight(value){notesHeight=Math.max(0,value||0);layout(false);}
  function documentHeight(value){
    pageHeight=Math.max(0,value||0);
    // Reader.unload reports zero after the old paper and controls are gone.
    // Reset all three extents together so the outgoing tree is never laid out
    // just to clear its temporary scroll bounds.
    if(!pageHeight){notesHeight=0;scrollFloor=0;gripSpace=null;}
    layout(false);
    if(pan?.uiChanged&&!wheelPreview){
      refreshGripGeometry();
      placeView(gripView(canvasScale,readingBounds(viewport),viewport.clientWidth),true,false);
    }
  }
  function measureViewportWidth({pinned=false,view}={}) {
    return view ? referenceFor(view, pinned).paperWidth * 2 : baseWidth();
  }
  function setReference(view,pinned) { reference=referenceFor(view,pinned);layout(false); }
  return {viewport, rotateView, get rotation(){return viewTurns();}, sheet, notesLayer, paperLayer, extent, trackObjectDrag, setCleanLayout, setFloatingMap, get gridMetrics(){return gridMetrics();}, get gridWidth(){return gridWidth;}, readingMode, restoreDocumentScale, setSideLayout, afterUserInput, canvasZoom, softwareZoom, beginCamera, endWindowResize, contentHeight, documentHeight, preserveScroll, reserveScrollTarget, cancelPan:endPan, cancelZoom, finishZoom, measureViewportWidth, setReference, get layoutReference(){return reference;}, get baseWidth(){return baseWidth();}, get fitZoom(){return cleanGrid()?1:viewZoom(viewport.clientWidth/logicalWidth());}, get sideColumnWidth(){return baseWidth()*sideColumnRatio;}, get zoomAnchor(){return wheelMetrics?.anchor;}, get cameraRasterScale(){return camera?.preview?.rasterScale;}, get cameraSweeping(){return !!camera?.preview?.sweeping;}, get cameraBounds(){return camera?.preview?.bounds;}, get cameraActive(){return !!camera;}, get cameraPreparing(){return !!camera?.preparing;}, get cameraLayoutChange(){return !!camera?.layoutChange;}, get canvasScale(){return canvasScale;}, get uiScale(){return uiScale;}, ratio, layout};
}
