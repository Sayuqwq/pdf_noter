import {readingBounds,readingPointer,toScreen} from './view-rotation.js';
import {canonicalEnds,pageCaret,selectionRects} from './pdf-text-geometry.js';

// The DOM selection remains the source for native copy, Shift selection and
// accessibility. Its font is a substitute and cannot position PDF glyphs.
export function installPdfTextSelection(reader){
  const events=new AbortController(),capture={capture:true,signal:events.signal};
  const viewport=reader.scrollContainer;
  let down=null,drag=null,frame=0,lastUp=null;
  const painted=new Map();

  function owner(node){
    const element=node?.nodeType===1?node:node?.parentElement;
    const el=element?.closest('.pdf-page,.translation-page');
    if(!el)return null;
    const p=(el.classList.contains('translation-page')?reader.translation?.pages:reader.pages)?.[Number(el.dataset.pageIndex)];
    return p?.el===el&&p.textLoaded&&el.isConnected?p:null;
  }
  function release(p){
    const item=painted.get(p);
    if(!item)return;
    delete p.text.dataset.pdfSelection;
    item.layer.remove();painted.delete(p);
  }
  function clearPaint(){
    for(const p of painted.keys())release(p);
  }
  function paint(){
    const s=getSelection();
    if(!s?.rangeCount||s.isCollapsed){clearPaint();return;}
    const range=s.getRangeAt(0),first=owner(range.startContainer),last=owner(range.endContainer);
    if(!first||!last||first.revision!==last.revision||
       !first.text.contains(range.startContainer)||!last.text.contains(range.endContainer)){
      clearPaint();return;
    }
    const included=p=>p.revision===first.revision&&p.index>=first.index&&p.index<=last.index&&p.textLoaded;
    for(const p of painted.keys())if(!included(p))release(p);
    if(first===last){paintPage(first,range);return;}
    // Multi-page copying must use the same glyph positions. Only visit the
    // resident text layers, without requesting pages or including UI labels.
    for(const p of reader.residentSurfaces){
      if(!included(p)||!p.text.firstElementChild)continue;
      const local=range.cloneRange();
      if(p!==first)local.setStart(p.text.firstElementChild.firstChild,0);
      if(p!==last){
        const n=p.text.lastElementChild.firstChild;
        local.setEnd(n,n.length);
      }
      paintPage(p,local);
    }
  }
  function paintPage(p,range){
    let item=painted.get(p);
    if(item&&item.start===range.startContainer&&item.end===range.endContainer&&
      item.from===range.startOffset&&item.to===range.endOffset)return;
    const rects=selectionRects(p,range);
    if(!rects.length){release(p);return;}
    if(!item){
      const layer=document.createElement('div');
      layer.className='pdf-selection-layer';layer.setAttribute('aria-hidden','true');
      p.el.append(layer);p.text.dataset.pdfSelection='';
      item={layer};painted.set(p,item);
    }
    Object.assign(item,{start:range.startContainer,end:range.endContainer,from:range.startOffset,to:range.endOffset});
    const layer=item.layer;
    for(let i=0;i<rects.length;i++){
      const [x,y,w,h]=rects[i];
      const el=layer.children[i]||layer.appendChild(document.createElement('div'));
      el.className='pdf-selection-rect';
      el.style.cssText='left:'+x*100+'%;top:'+y*100+'%;width:'+w*100+'%;height:'+h*100+'%';
    }
    while(layer.childElementCount>rects.length)layer.lastChild.remove();
  }
  function cancel(){
    if(drag?.captured&&drag.page.text.hasPointerCapture(drag.id))drag.page.text.releasePointerCapture(drag.id);
    drag=down=null;
    cancelAnimationFrame(frame);frame=0;
  }
  function wordEnds(g,focus){
    const [start,end]=g.segment;
    const backward=g.node===focus.node?(focus.segment?.[0]??focus.offset)<start:
      !!(g.node.compareDocumentPosition(focus.node)&Node.DOCUMENT_POSITION_PRECEDING);
    const anchor={node:g.node,offset:backward?end:start};
    const target={node:focus.node,offset:focus.segment?.[backward?0:1]??focus.offset};
    if(g.node===focus.node)target.offset=backward?Math.min(start,target.offset):Math.max(end,target.offset);
    return [anchor,target];
  }
  function select(point){
    const g=drag;
    if(!g||g.doc!==reader.document||!g.node.isConnected||g.page.textVersion!==g.version){cancel();return;}
    g.point=point;
    const {clientX:x,clientY:y}=point;
    if(!g.moved&&Math.hypot(x-g.x,y-g.y)<.5)return;
    g.moved=true;
    let p=g.page,box=readingBounds(p.el);
    if(x<box.left||x>box.right||y<box.top||y>box.bottom){
      const screen=toScreen(x,y),other=owner(document.elementFromPoint(screen.x,screen.y));
      if(other&&other!==p&&other.revision===p.revision){p=other;box=readingBounds(p.el);}
    }
    const focus=pageCaret(p,x,y,box,!!g.segment);
    if(!focus)return;
    const ends=g.segment?wordEnds(g,focus):[g,focus];
    const [a,b]=canonicalEnds(g.page,...ends,p);
    const s=getSelection();
    if(s.anchorNode===a.node&&s.anchorOffset===a.offset&&s.focusNode===b.node&&s.focusOffset===b.offset)return;
    s.setBaseAndExtent(a.node,a.offset,b.node,b.offset);
    paint();
  }
  function begin(event){
    if(!down||event.defaultPrevented||event.button!==0||event.detail>2||!event.target.closest?.('.pdf-text-layer'))return;
    const p=owner(event.target);
    if(!p||(!p.revision&&reader.tool!=='select')||p.el.inert||p.el.hidden||!p.text.contains(down.target))return;
    const point=readingPointer(down),{clientX:x,clientY:y}=point;
    const target=pageCaret(p,x,y,readingBounds(p.el),event.detail===2&&!event.shiftKey);
    if(!target)return;
    const native=getSelection(),extend=event.shiftKey&&p.text.contains(native.anchorNode);
    const anchor=extend?{node:native.anchorNode,offset:native.anchorOffset}:target;
    event.preventDefault();
    if(!p.revision&&!viewport.contains(document.activeElement))viewport.focus?.({preventScroll:true});
    drag={page:p,doc:reader.document,version:p.textVersion,node:anchor.node,offset:anchor.offset,
      x,y,id:down.pointerId,point,segment:target.segment,moved:extend,view:readingBounds(viewport)};
    if(extend)select(point);
    else if(target.segment){
      native.setBaseAndExtent(target.node,target.segment[0],target.node,target.segment[1]);
      paint();
    }
    else{native.collapse(anchor.node,anchor.offset);clearPaint();}
  }
  function scroll(){
    frame=0;
    if(!drag||!drag.moved)return;
    const p=drag.point,box=drag.view=readingBounds(viewport);
    const delta=(x,a,b)=>x<a?Math.max(-24,x-a):x>b?Math.min(24,x-b):0;
    const dx=delta(p.clientX,box.left,box.right),dy=delta(p.clientY,box.top,box.bottom);
    if(dx||dy)viewport.scrollBy(dx/reader.scrollRatio(),dy/reader.scrollRatio());
    select(p);
  }
  function schedule(){
    if(drag&&!frame)frame=requestAnimationFrame(scroll);
  }
  function move(event){
    if(!drag||event.pointerId!==drag.id)return;
    // A hover (button -1) can be interleaved with captured input. Only a
    // genuine left-button transition during a chord substitutes for pointerup.
    if(!(event.buttons&1)){
      if(event.button===0)finish(event);
      return;
    }
    const point=readingPointer(event);
    select(point);
    if(!drag?.moved)return;
    // A normal click must still target the original link or annotation.
    // Capture only a drag, so release outside the text layer still finishes it.
    if(!drag.captured&&event.isTrusted){
      drag.page.text.setPointerCapture(drag.id);
      drag.captured=true;
    }
    const v=drag.view;
    if(point.clientX<v.left||point.clientX>v.right||point.clientY<v.top||point.clientY>v.bottom)schedule();
  }
  function finish(event){
    if(!drag||event.pointerId!==drag.id)return;
    const g=drag;
    select(readingPointer(event));cancel();
    if(g.moved&&!g.page.revision&&(!reader.container.contains(event.target)||event.type!=='pointerup'))reader.queueSelectionRead();
  }
  // Chromium rounds click events even if the pointer landed on a fractional
  // glyph edge. Only reuse the release belonging to this particular click.
  function clickPoint(e){
    if(e.detail&&lastUp&&e.pointerId===lastUp.id&&Math.abs(e.timeStamp-lastUp.time)<100&&
       Math.abs(e.clientX-lastUp.x)<1&&Math.abs(e.clientY-lastUp.y)<1)return lastUp.point;
    return readingPointer(e);
  }
  window.addEventListener('pointerdown',event=>{
    lastUp=null;
    if(event.button===0&&event.isPrimary){
      cancel();
      if(event.pointerType!=='touch')down=event;
    }
  },capture);
  document.addEventListener('mousedown',begin,{signal:events.signal});
  window.addEventListener('pointermove',move,capture);
  window.addEventListener('pointerup',event=>{
    if(event.button===0){
      const {clientX,clientY}=readingPointer(event);
      lastUp={id:event.pointerId,time:event.timeStamp,x:event.clientX,y:event.clientY,point:{clientX,clientY}};
    }
    finish(event);
    if(event.pointerId===down?.pointerId)down=null;
  },capture);
  window.addEventListener('pointercancel',event=>{if(event.pointerId===down?.pointerId)cancel();},capture);
  viewport.addEventListener('scroll',schedule,{passive:true,signal:events.signal});
  window.addEventListener('blur',cancel,{signal:events.signal});
  document.addEventListener('selectionchange',paint,capture);
  return {cancel,clickPoint,release,loaded(){if(painted.size>1)paint();},
    reset(){cancel();clearPaint();lastUp=null;},destroy(){cancel();clearPaint();events.abort();}};
}
