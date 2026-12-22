import {readingBounds,readingFragments} from './view-rotation.js';
import {captureBodyScroll} from './body-scroll-position.js';
import {boardDragDelta,boardTransform} from './board-geometry.js';
import {createResizeTravel,reprojectSheetBox,resizeOnSheet} from './edge-resize.js';

// The reading viewport and the editing chrome have separate dimensions. All
// measurements here are in the card's untransformed layout coordinates.
export function readingBodyViewport(scroll) {
  if (!scroll) return null;
  const box=getComputedStyle(scroll), body=getComputedStyle(scroll.querySelector('.card-body'));
  // Blink reports different used widths for scroll containers with overlay and
  // classic scrollbars. Measure the rendered card in its own layout coordinates.
  const content=scroll.querySelector('.card-body'), bounds=readingBounds(content);
  const scale=bounds.width/parseFloat(body.width);
  const rect=readingBounds(scroll), card=readingBounds(scroll.closest('.note-card'));
  const typography=Object.fromEntries(['fontFamily','fontSize','fontStyle','fontWeight','fontStretch',
    'letterSpacing','wordSpacing','fontKerning','fontFeatureSettings','lineBreak','wordBreak','whiteSpace',
    'textIndent','tabSize','overflowWrap','padding'].map(key=>[key,body[key]]));
  typography.lineHeight=String(parseFloat(body.lineHeight)/parseFloat(body.fontSize));
  return {insetX:scale>0?(rect.left-card.left)/scale:0,insetY:scale>0?(rect.top-card.top)/scale:0,
    width:scale>0?rect.width/scale:parseFloat(box.width),height:scale>0?rect.height/scale:parseFloat(box.height),
    overflowing:scroll.scrollHeight>scroll.clientHeight+1,position:captureBodyScroll(scroll),typography};
}

// The editor lives on the board. Its temporary offset is discarded on close.
export function attachComposerPlacement(host, workspace, opening, onMove, onFinish) {
  let left=0,top=0,dx=0,dy=0,drag=null,frame=0;
  let anchor=null, fieldOffset=null;
  function paint() {
    host.style.left=(left+dx)+'px';host.style.top=(top+dy)+'px';
  }
  function place(x,y,boardScale,renderScale) {
    host.style.setProperty('--editor-screen-scale',String(boardScale*renderScale));
    anchor={x,y,renderScale};
    left=x;top=y;
    if(fieldOffset){
      left=(opening?x:0)+fieldOffset.x;top=(opening?y:0)+fieldOffset.y;
    }else if(opening){
      left+=opening.insetX*renderScale;top+=opening.insetY*renderScale;
    }
    if(opening||fieldOffset) {
      const field=readingBounds(host.querySelector('.editor-body-viewport'));
      const outer=readingBounds(host);
      left-=(field.left-outer.left)/boardScale;top-=(field.top-outer.top)/boardScale;
    }
    paint();
  }
  function setFieldOffset(value,scale) {
    fieldOffset=value;
    if(anchor)place(anchor.x,anchor.y,scale,anchor.renderScale);
  }
  function positionField(box,scale) {
    if(!anchor)return;
    const board=readingBounds(host.parentElement);
    setFieldOffset({x:(box.left-board.left)/scale-dx-(opening?anchor.x:0),
      y:(box.top-board.top)/scale-dy-(opening?anchor.y:0)},scale);
  }
  function applyMove() {
    frame=0;
    const delta=boardDragDelta(drag.start,drag.point,drag.board,boardTransform(workspace));
    dx=drag.dx+delta.x;dy=drag.dy+delta.y;paint();onMove();
  }
  function move(e) {
    if(!drag||e.pointerId!==drag.start.pointerId)return;
    drag.point=e;
    if(!frame)frame=requestAnimationFrame(applyMove);
  }
  function stop(e) {
    if(!drag||(e?.pointerId!=null&&e.pointerId!==drag.start.pointerId))return;
    if(e?.type==='lostpointercapture'&&e.target!==host)return;
    cancelAnimationFrame(frame);frame=0;
    const {start,untrack}=drag;
    if(e?.type==='pointerup'){drag.point=e;applyMove();}
    else {dx=drag.dx;dy=drag.dy;paint();}
    drag=null;untrack();delete host.dataset.moving;
    if(host.hasPointerCapture(start.pointerId))host.releasePointerCapture(start.pointerId);
    if(e)onFinish();
  }
  function down(e) {
    if(drag||e.button!==0||!e.isPrimary||e.target.closest('button'))return;
    if(e.target!==host&&!e.target.closest('.annotation-header'))return;
    e.preventDefault();e.stopPropagation();
    drag={start:e,point:e,board:boardTransform(workspace),dx,dy,untrack:workspace.trackObjectDrag(e,move,stop)};
    host.dataset.moving='';host.setPointerCapture(e.pointerId);
  }
  const events=new AbortController(),options={signal:events.signal};
  host.addEventListener('pointerdown',down,options);
  host.addEventListener('pointermove',move,options);
  for(const type of ['pointerup','pointercancel','lostpointercapture'])host.addEventListener(type,stop,options);
  window.addEventListener('blur',stop,options);
  return {place,positionField,setFieldOffset,get fieldOffset(){return fieldOffset;},destroy(){events.abort();stop();}};
}

export function attachEditorViewport(host, editor, initial, onResize, workspace, placement, getBounds) {
  host.style.removeProperty('--editor-body-width');
  const frame=document.createElement('div');
  frame.className='editor-body-viewport';
  editor.before(frame);
  frame.append(editor);
  function size(width,height) {
    frame.style.width=width+'px';
    frame.style.height=height+'px';
    host.style.setProperty('--editor-body-width',width+'px');
    frame.classList.add('sized');
  }
  if(initial) {
    Object.assign(editor.style,initial.typography);
    editor.style.setProperty('--leafnote-font-size',initial.typography.fontSize);
    size(initial.width,initial.height);
  }

  let natural=0, baseline=0, pending=0, gesture=null;
  let cornerDragged=false, firstCornerClick=false;
  const automatic=Boolean(initial);
  function contentHeight(){
    // Range rectangles follow real wrapped lines, without changing the focused
    // editable's height, selection, scroll position or reserved scrollbar gutter.
    if(editor.scrollHeight>editor.clientHeight+1)return editor.scrollHeight;
    const range=document.createRange();range.selectNodeContents(editor);
    const box=readingBounds(editor), scale=box.width/editor.offsetWidth;
    if(!(scale>0))return null;
    const css=getComputedStyle(editor);
    let bottom=box.top;
    for(const rect of readingFragments(range))bottom=Math.max(bottom,rect.bottom);
    return Math.max(parseFloat(css.lineHeight)||16,(bottom-box.top)/scale+editor.scrollTop)+parseFloat(css.paddingBottom||0);
  }
  function reset(){
    if(!automatic)return;
    natural=contentHeight();baseline=parseFloat(frame.style.height);
  }
  // The host transform normally scales the field without reflow. Only a width
  // clamp changes its local dimensions. Keep temporary manual resizes separate.
  let readingSize=initial;
  function syncCardViewport(scroll){
    if(!scroll||!readingSize||gesture||placement?.fieldOffset)return;
    const next=readingBodyViewport(scroll);
    if(!next||Math.abs(next.width-readingSize.width)<.1)return;
    const extra=parseFloat(frame.style.height)-readingSize.height;
    size(next.width,Math.max(16,next.height+extra));
    readingSize=next;
    reset();
  }
  function availableHeight(){
    const scale=readingBounds(frame).width/frame.offsetWidth;
    return (readingBounds(workspace?.viewport)?.height||innerHeight)/scale-(host.offsetHeight-frame.offsetHeight)-12;
  }
  function adjust(){
    pending=0;
    if(!automatic||gesture||!frame.isConnected)return;
    const next=contentHeight();if(next===null||natural===null)return;
    const desired=Math.min(Math.max(baseline,availableHeight()),Math.max(16,baseline+next-natural));
    if(Math.abs(parseFloat(frame.style.height)-desired)>.5){frame.style.height=desired+'px';onResize();}
  }
  const observer=new MutationObserver(()=>{if(!pending)pending=requestAnimationFrame(adjust);});
  function finishOpening(){
    if(!automatic)return;
    // Focus and the restored caret determine which Markdown delimiters occupy space.
    if(!initial.overflowing && editor.scrollHeight>editor.clientHeight+1){
      const height=Math.min(editor.scrollHeight,availableHeight());
      if(height>initial.height){frame.style.height=height+'px';onResize();}
    }
    reset();
    observer.observe(editor,{childList:true,subtree:true,characterData:true});
  }
  for(const edge of ['n','ne','e','se','s','sw','w','nw']) {
    const grip=document.createElement('span');
    grip.className='editor-body-grip resize-'+edge;
    grip.dataset.edge=edge;
    grip.title='临时调整编辑区'+(edge.length===2?'大小':/[ew]/.test(edge)?'宽度':'高度');
    frame.append(grip);
  }
  const transform=()=>workspace?boardTransform(workspace):{left:0,top:0,scale:1};
  function begin(event) {
    const grip=event.target.closest('.editor-body-grip');
    if(!grip||gesture||event.button!==0)return;
    event.preventDefault();event.stopPropagation();
    const box=readingBounds(frame),before=transform();
    const lane=getBounds?.();
    const limits=lane&&box.left<lane.right&&box.right>lane.left?lane:
      readingBounds(workspace?.sheet)??{left:0,right:innerWidth,top:0,bottom:innerHeight};
    // A dragged editor may already extend outside the lane. Keep its starting
    // field intact and do not let its expanding chrome move this gesture's limit.
    const paper={left:Math.min(box.left,limits.left),right:Math.max(box.right,limits.right),
      top:Math.min(box.top,limits.top),bottom:Math.max(box.bottom,limits.bottom)};
    const edge=grip.dataset.edge;
    cornerDragged=false;
    if(edge!=='se')firstCornerClick=false;
    const untrack=workspace?.trackObjectDrag(event,move,end,edge);
    gesture={grip,start:event,edge,box,before,paper,untrack,travel:untrack?.travel??createResizeTravel(event,edge),
      fieldScale:box.width/parseFloat(getComputedStyle(frame).width),offset:placement?.fieldOffset,
      previousStyle:frame.getAttribute('style'),wasSized:frame.classList.contains('sized'),
      widthVar:host.style.getPropertyValue('--editor-body-width'),changed:false};
    grip.setPointerCapture(event.pointerId);
  }
  function move(event) {
    const g=gesture;
    if(!g||event.pointerId!==g.start.pointerId)return;
    g.travel.observe(event);
    const now=transform(),fieldScale=g.fieldScale*now.scale/g.before.scale;
    if(g.edge==='se'&&!cornerDragged){
      const delta=boardDragDelta(g.start,event,g.before,now);
      if(!g.travel.hasRawMotion&&now.scale===g.before.scale&&Math.hypot(delta.x,delta.y)*now.scale<=3)return;
      cornerDragged=true;
    }
    const box=resizeOnSheet(g.box,g.start,g.before,now,{direction:g.edge,point:event,travel:g.travel,
      bounds:reprojectSheetBox(g.paper,g.before,now),minWidth:32*fieldScale,minHeight:16*fieldScale});
    const current=readingBounds(frame);
    if(Math.abs(box.left-current.left)<.05&&Math.abs(box.top-current.top)<.05&&
       Math.abs(box.width-current.width)<.05&&Math.abs(box.height-current.height)<.05)return;
    size(box.width/fieldScale,box.height/fieldScale);
    if(placement)placement.positionField(box,now.scale);
    else {
      const actual=readingBounds(frame);
      frame.style.left=((parseFloat(frame.style.left)||0)+(box.left-actual.left)/fieldScale)+'px';
      frame.style.top=((parseFloat(frame.style.top)||0)+(box.top-actual.top)/fieldScale)+'px';
    }
    g.changed=true;onResize();
  }
  function end(event) {
    const g=gesture;
    if(!g||(event?.pointerId!=null&&event.pointerId!==g.start.pointerId))return;
    if(event?.type==='pointerup')move(event);
    else if(g.changed) {
      if(g.previousStyle===null)frame.removeAttribute('style');else frame.setAttribute('style',g.previousStyle);
      frame.classList.toggle('sized',g.wasSized);
      host.style.setProperty('--editor-body-width',g.widthVar);
      placement?.setFieldOffset(g.offset,transform().scale);
      onResize();
    }
    gesture=null;g.untrack?.();
    if(g.grip.hasPointerCapture(g.start.pointerId))g.grip.releasePointerCapture(g.start.pointerId);
    reset();
    if(g.expandOnRelease && event?.type==='pointerup' && !cornerDragged)expand();
  }
  const events=new AbortController(),options={signal:events.signal};
  function expand(){
    const view=readingBounds(workspace?.viewport)??{left:0,top:0,right:innerWidth,bottom:innerHeight};
    const field=readingBounds(frame),outer=readingBounds(host);
    const scale=field.width/parseFloat(getComputedStyle(frame).width);
    if(!(scale>0))return;
    const leftInset=field.left-outer.left,rightInset=outer.right-field.right,margin=8;
    const width=Math.max(field.width,Math.min(800,view.right-view.left-leftInset-rightInset-2*margin));
    const scroll=editor.scrollTop;
    if(width>field.width)size(width/scale,field.height/scale);
    // At the new width the toolbar may wrap; measure the actual chrome before
    // budgeting height or placing the field.
    const sized=readingBounds(frame),shell=readingBounds(host);
    const topInset=sized.top-shell.top,bottomInset=shell.bottom-sized.bottom;
    // High zoom can put the toolbar and footer outside the view even before
    // expansion. In that case keep the text area accessible on its own.
    const available=view.bottom-view.top-2*margin;
    const fitShell=topInset+field.height+bottomInset<=available;
    const height=Math.max(field.height,Math.min(480,fitShell?available-topInset-bottomInset:available));
    if(width===field.width && height===field.height)return;
    size(width/scale,height/scale);
    const inside=(old,min,max)=>max<min?old:Math.max(min,Math.min(old,max));
    placement?.positionField({left:inside(field.left,view.left+margin+leftInset,view.right-margin-rightInset-width),
      top:inside(field.top,view.top+margin+(fitShell?topInset:0),
        view.bottom-margin-(fitShell?bottomInset:0)-height)},transform().scale);
    editor.scrollTop=scroll;reset();onResize();
  }
  frame.addEventListener('click',event=>{
    if(event.detail===1)firstCornerClick=event.target.dataset.edge==='se'&&!cornerDragged;
  },options);
  frame.addEventListener('dblclick',event=>{
    if(event.button!==0||event.target.dataset.edge!=='se'||!firstCornerClick||cornerDragged)return;
    event.preventDefault();event.stopPropagation();firstCornerClick=false;
    // Desktop raw input can finish delivering the release after Chromium's dblclick.
    if(gesture)gesture.expandOnRelease=true;
    else expand();
  },options);
  frame.addEventListener('pointerdown',begin,options);
  frame.addEventListener('pointermove',move,options);
  for(const type of ['pointerup','pointercancel','lostpointercapture'])frame.addEventListener(type,end,options);
  window.addEventListener('blur',end,options);
  host.addEventListener('keydown',event=>{
    if(gesture&&event.key==='Escape'&&!event.isComposing){event.preventDefault();event.stopImmediatePropagation();end();}
  },{capture:true,signal:events.signal});
  return {finishOpening,syncCardViewport,destroy(){end();events.abort();observer.disconnect();cancelAnimationFrame(pending);}};
}
