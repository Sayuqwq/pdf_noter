import {readingPointer,readingBounds} from './view-rotation.js';
import {axisGesture} from './object-movement.js';
import {boardDragDelta,boardDragPoint,boardTransform} from './board-geometry.js';
import {resizeOnSheet} from './edge-resize.js';
import {cardPageIndex} from './annotation-links.js';
const clamp = (n, min, max) => Math.max(min, Math.min(max, n));
import {isImageFile as imageFile, imageUrl, transferImageFiles, uploadImage, completeVectorPreview} from './image-formats.js';

/** Independent, page-relative image annotations shared by both columns. */
export function createImageObjects({workspace, reader, dragAxis=axisGesture, board, getDocument, getNotes, tabAnnotations, onSelect, onCommit, onPreview, beforeGesture, onInsert, onPending, onError}) {
  const layer = document.createElement('div'); layer.className = 'image-objects'; workspace.notesLayer.append(layer);
  const nodes = new Map(); let selected = null, gesture = null, lastPoint = null, frame = 0, destroyed = false;
  const scale = () => workspace.ratio() * workspace.canvasScale;
  function pageBounds(index, surface) {
    return surface === 'pdf' ? reader.getPageClientRect(index) : reader.getNotesPageClientRect(index);
  }
  function visualLeft(b, x) {
    return b.left + x*b.width;
  }
  function normalizedLeft(b, left) {
    return (left-b.left)/b.width;
  }
  function hit(x, y) {
    const notes=reader.notesHit(x,y);
    if (notes) {
      const pageIndex=notes.pageIndex, b=pageBounds(pageIndex,'notes');
      if (!b) return null;
      return {surface:'notes',pageIndex,x:(x-b.left)/b.width,y:(y-b.top)/b.height};
    }
    const page=reader.pageAtClientPoint(x,y);
    if(page){const b=pageBounds(page.index,'pdf');return {surface:'pdf',pageIndex:page.index,x:(x-b.left)/b.width,y:(y-b.top)/b.height};}
    return null;
  }
  function insertionTarget(event) {
    if(reader.isTranslationTarget?.(event?.target))return null;
    if (event && Number.isFinite(readingPointer(event).clientX) && Number.isFinite(readingPointer(event).clientY)) return hit(readingPointer(event).clientX,readingPointer(event).clientY);
    const card = document.activeElement?.closest?.('.note-card, #annotation-composer[data-note-id]');
    if (card) {
      const note = getNotes().find(n => n.id === (card.dataset.id || card.dataset.noteId)), b = note && pageBounds(cardPageIndex(note),'notes'), c = readingBounds(card);
      if (b) return hit(c.left+c.width/2,c.top+c.height/2);
    }
    if (lastPoint?.documentId === getDocument()?.id) return lastPoint.target;
    const index = reader.currentPage || 0, b = pageBounds(index,'pdf'); if (!b||reader.isTranslatedPage?.(index)) return null;
    const v = readingBounds(workspace.viewport);
    return {surface:'pdf',pageIndex:index,x:clamp((v.left+v.width/2-b.left)/b.width,0,1),y:clamp((v.top+v.height/2-b.top)/b.height,0,1)};
  }
  function setBox(node, b) {
    const sheet = readingBounds(workspace.sheet), s = scale();
    Object.assign(node.style, {left:`${(b.left-sheet.left)/s}px`,top:`${(b.top-sheet.top)/s}px`,width:`${b.width/s}px`,height:`${b.height/s}px`});
  }
  function render() {
    const notes = getNotes().filter(n => n.type === 'image' && n.assetId && n.rects?.[0]&&!tabAnnotations?.pending(n)); const ids = new Set(notes.map(n => n.id));
    for (const [id,node] of nodes) if (!ids.has(id)) { node.remove(); nodes.delete(id); }
    for(const note of notes)renderOne(note);
  }
  function renderOne(note){
      let node = nodes.get(note.id);
      if (!node) {
        node = document.createElement('div'); node.className = 'image-object'; node.dataset.id = note.id;
        const img = document.createElement('img'); img.draggable = false; img.alt = ''; node.append(img);
        for (const corner of ['n','ne','e','se','s','sw','w','nw']) { const handle = document.createElement('span'); handle.className = `image-handle image-handle-${corner}`; handle.dataset.corner = corner; node.append(handle); }
        node.addEventListener('pointerdown', start); node.addEventListener('dblclick', event => {event.stopPropagation(); onSelect(note.id,true);});
        if(tabAnnotations)tabAnnotations.insert(layer,node,note);else layer.append(node);
        nodes.set(note.id,node);
      }
      const src = imageUrl(note); if (node.firstChild.getAttribute('src') !== src) node.firstChild.setAttribute('src',src);
      node.classList.toggle('selected', selected === note.id);
      node.classList.toggle('ai-note',note.ai===true);
      if (gesture?.id === note.id) return;
      node.firstChild.style.objectFit=note.stretchImage?'fill':'';
      const b = pageBounds(note.pageIndex,note.surface || 'pdf'), r = note.rects[0];
      if (!b || ((note.surface||'pdf')==='pdf'&&reader.isTranslatedPage?.(note.pageIndex))) { node.hidden = true; return; } node.hidden = false;
      let box={left:visualLeft(b,r[0]),top:b.top+r[1]*b.height,width:r[2]*b.width,height:r[3]*b.height};
      // Viewport changes can move an otherwise valid page-relative rectangle
      // outside the board. Fit only its display; never rewrite stored geometry.
      if ((note.surface || 'pdf')==='notes') {
        const bounds=reader.getNotesClientRect(note.pageIndex);
        if (!bounds) { node.hidden=true; return; }
        const factor=Math.min(1,bounds.width/box.width,bounds.height/box.height);
        const width=box.width*factor,height=box.height*factor;
        box={left:clamp(box.left,bounds.left,bounds.right-width),top:clamp(box.top,bounds.top,bounds.bottom-height),width,height};
      }
      setBox(node,box);
  }
  function select(id,direct=false) {const old=nodes.get(selected);old?.classList.remove('selected','direct-target');selected=id;const node=nodes.get(id);node?.classList.add('selected');node?.classList.toggle('direct-target',direct);}
  function start(event) {
    if (event.button !== 0) return; event.preventDefault(); event.stopPropagation();
    const node = event.currentTarget, note = getNotes().find(n=>n.id===node.dataset.id); if (!note) return;
    if((note.surface||'pdf')==='pdf'&&reader.isTranslatedPage?.(note.pageIndex))return;
    if (beforeGesture?.() === false) return;
    onSelect(note.id,false);
    // Pointer capture prevents native focus transfer. Leave any previously
    // focused input so Delete/clipboard keys address the selected image.
    workspace.viewport.focus({preventScroll:true});
    const r = readingBounds(node);
    gesture = {id:note.id,note,node,corner:event.target.dataset.corner || '',surface:note.surface || 'pdf',pageIndex:note.pageIndex,startX:readingPointer(event).clientX,startY:readingPointer(event).clientY,initial:r,box:{left:r.left,top:r.top,width:r.width,height:r.height},pointer:event.pointerId,x:readingPointer(event).clientX,y:readingPointer(event).clientY,dragged:false};
    gesture.before=boardTransform(workspace);gesture.start=event;
    if(!gesture.corner)gesture.axis=dragAxis(event,applyMove,[node],'image',r);
    else gesture.magnet=dragAxis.resize?.(node,note,'image',()=>{if(gesture?.dragged)updateGesture();});
    gesture.untrack=workspace.trackObjectDrag(event,p=>{
      const g=gesture;
      if(g&&takePoint(g.axis?g.axis.point(p):p))updateGesture();
    },finish,gesture.corner);
    node.setPointerCapture(event.pointerId); node.addEventListener('pointermove',move); node.addEventListener('pointerup',finish); node.addEventListener('pointercancel',cancel); node.addEventListener('lostpointercapture',cancel);
  }
  function updateGesture() {
    if (!gesture) return; const g=gesture, a=g.initial,now=boardTransform(workspace),factor=now.scale/g.before.scale;
    if (!g.corner){
      g.box={left:g.lock==='y'?now.left+(a.left-g.before.left)*factor:g.x-(g.startX-a.left)*factor,
        top:g.lock==='x'?now.top+(a.top-g.before.top)*factor:g.y-(g.startY-a.top)*factor,width:a.width*factor,height:a.height*factor};
    }
    else {
      const bounds=g.surface==='notes'?reader.getNotesClientRect(g.pageIndex):pageBounds(g.pageIndex,'pdf');
      if(!bounds)return;
      g.box=resizeOnSheet(a,g.start,g.before,now,{direction:g.corner,point:{clientX:g.x,clientY:g.y},bounds,
        minWidth:8*factor,minHeight:8*factor*a.height/a.width,aspect:a.width/a.height,travel:g.untrack.travel,snap:g.magnet?.project});
      if(g.corner.length===1)g.node.firstChild.style.objectFit='fill';
    }
    setBox(g.node,g.box);onPreview?.(g.note);
  }
  function scrollTick() {
    frame=0; if (!gesture) return; updateGesture();const v=readingBounds(workspace.viewport), edge=45;
    const vx=gesture.lock==='y'?0:gesture.x<v.left+edge ? -12 : gesture.x>v.right-edge ? 12 : 0, vy=gesture.lock==='x'?0:gesture.y<v.top+edge ? -12 : gesture.y>v.bottom-edge ? 12 : 0;
    if ((vx || vy)&&!gesture.panning&&!gesture.corner) { workspace.viewport.scrollBy(vx,vy);updateGesture();frame=requestAnimationFrame(scrollTick); }
  }
  function move(event) { if (!gesture || event.pointerId!==gesture.pointer) return;applyMove(gesture.axis?gesture.axis.point(event):event); }
  function takePoint(event){
    const g=gesture;if(!g)return false;
    g.lock=event.axis;g.x=readingPointer(event).clientX;g.y=readingPointer(event).clientY;g.panning=!!(event.buttons&2);
    if(!g.dragged){
      const d=boardDragDelta(g.start,event,g.before,boardTransform(workspace));
      if(!g.untrack?.travel?.hasRawMotion&&Math.hypot(d.x,d.y)*g.before.scale<3)return false;
    }
    g.dragged=true;return true;
  }
  function applyMove(event){if(takePoint(event)&&!frame)frame=requestAnimationFrame(scrollTick);}
  function cleanup() { const g=gesture; if (!g) return;g.untrack?.();g.axis?.close();g.magnet?.close(); cancelAnimationFrame(frame); frame=0; g.node.removeEventListener('pointermove',move); g.node.removeEventListener('pointerup',finish); g.node.removeEventListener('pointercancel',cancel); g.node.removeEventListener('lostpointercapture',cancel); gesture=null; if(g.node.hasPointerCapture(g.pointer))g.node.releasePointerCapture(g.pointer); }
  function cancel() { if(gesture){const note=gesture.note;cleanup();renderOne(note);onPreview?.(note);} }
  function finish(event) {
    if (!gesture || event.pointerId!==gesture.pointer) return;
    const input=gesture.axis?gesture.axis.point(event):event;
    if (!takePoint(input)) { cleanup(); return; }
    const now=boardTransform(workspace);
    const point=gesture.axis?boardDragPoint(gesture.start,input,gesture.before,now):event;
    const raw=input.unsnapped?boardDragPoint(gesture.start,input.unsnapped,gesture.before,now):point;
    gesture.x=readingPointer(point).clientX; gesture.y=readingPointer(point).clientY; updateGesture();
    const g=gesture, target=g.corner ? {surface:g.surface,pageIndex:g.pageIndex} : hit(readingPointer(raw).clientX,readingPointer(raw).clientY), note=g.note; cleanup();
    if (!target || !note) { renderOne(note);onPreview?.(note); return; }
    const bounds=target.surface==='notes' ? reader.getNotesClientRect(target.pageIndex) : pageBounds(target.pageIndex,'pdf');
    if (!bounds) { renderOne(note);onPreview?.(note); return; }
    const factor=Math.min(1,bounds.width/g.box.width,bounds.height/g.box.height), w=g.box.width*factor,h=g.box.height*factor;
    const left=clamp(g.box.left,bounds.left,bounds.left+bounds.width-w), top=clamp(g.box.top,bounds.top,bounds.top+bounds.height-h);
    if(target.surface==='notes') target.pageIndex=reader.notesPageAt(top+h/2,target.pageIndex);
    const b=pageBounds(target.pageIndex,target.surface);
    if (!b) { renderOne(note);onPreview?.(note); return; }
    const rect=[normalizedLeft(b,left),(top-b.top)/b.height,w/b.width,h/b.height];
    if (note.pageIndex !== target.pageIndex || (note.surface || 'pdf') !== target.surface || rect.some((v,i)=>Math.abs(v-note.rects[0][i])>1e-7)) {
      const previousPage=note.pageIndex;note.pageIndex=target.pageIndex; note.surface=target.surface; note.rects=[rect];
      if(g.corner.length===1)note.stretchImage=true;
      onCommit(note,previousPage);
    }
    renderOne(note);onPreview?.(note);
  }
  function prepareInsertion(target) {
    if(reader.cleanReading)throw new Error('请先关闭纯净浏览，再插入图片。');
    if (target && Number.isFinite(target.clientX) && Number.isFinite(target.clientY)) target=insertionTarget(target);
    target=target === undefined ? insertionTarget() : target; const doc=getDocument();
    if (!doc?.id || !target || (target.surface==='pdf'&&reader.isTranslatedPage?.(target.pageIndex)) || !pageBounds(target.pageIndex,target.surface)) throw new Error('请将图片放在原文或批注区内。');
    const b=pageBounds(target.pageIndex,target.surface);
    const bounds=target.surface==='notes' ? reader.getNotesClientRect(target.pageIndex) : b;
    if (!bounds) throw new Error('请将图片放在页面内。');
    const references=target.surface==='notes' ? reader.pages.map((_,index)=>({index,rect:pageBounds(index,'notes')})).filter(item=>item.rect && !!item.rect.mirror===!!b.mirror).sort((a,c)=>a.rect.top-c.rect.top) : null;
    const geometry=rect=>({left:rect.left,top:rect.top,right:rect.right,bottom:rect.bottom,width:rect.width,height:rect.height,mirror:!!rect.mirror});
    return {doc, target:{...target}, b:geometry(b), bounds:geometry(bounds), references:references?.map(item=>({index:item.index,rect:geometry(item.rect)})) || null};
  }
  async function insertFile(file,target,options={}) {
    if (!imageFile(file)) throw new Error('请选择 SVG、PNG、JPEG 或 WebP 图片。');
    const {doc,target:point,b,bounds,references}=options.prepared || prepareInsertion(target);
    let finish;const pending=new Promise(resolve=>{finish=resolve;});onPending?.(doc,pending);
    try {
      const asset=options.asset ? await completeVectorPreview(options.asset) : await uploadImage(file);
      if (destroyed) return;
      const {width,height}=asset;
      const w=Math.min(b.width*.4,bounds.height*width/height,bounds.width), h=w*height/width;
      const x=b.left+point.x*b.width;
      const left=clamp(x-w/2,bounds.left,bounds.left+bounds.width-w), top=clamp(b.top+point.y*b.height-h/2,bounds.top,bounds.top+bounds.height-h);
      let pageIndex=point.pageIndex;
      let reference=b;
      if(references?.length){const found=references.find((item,i)=>i===references.length-1 || top+h/2<(item.rect.top+item.rect.height+references[i+1].rect.top)/2);pageIndex=found.index;reference=found.rect;}
      const rect=[normalizedLeft(reference,left),(top-reference.top)/reference.height,w/reference.width,h/reference.height];
      const caption={}; for(const key of ['comment','commentHtml','commentSource','color','style','textColor','cardSize']) if(options.caption?.[key]!==undefined) caption[key]=structuredClone(options.caption[key]);
      if (options.caption) caption.position={x:30,y:rect[1]*(doc.pages?.[pageIndex]?.height || 0)};
      onInsert({type:'image',surface:point.surface,pageIndex,rects:[rect],assetId:asset.id,...(asset.svgAssetId?{svgAssetId:asset.svgAssetId}:{}),quote:file.name || 'image.png',comment:'',...caption},doc);
    }
    finally { finish(); }
  }
  function nudge(note,dx,dy){
    const surface=note.surface||'pdf',b=pageBounds(note.pageIndex,surface),box=readingBounds(nodes.get(note.id));
    const limits=surface==='notes'?reader.getNotesClientRect(note.pageIndex):b;
    if(!box||!limits||!b)return false;
    const left=clamp(box.left+dx,limits.left,limits.right-box.width),top=clamp(box.top+dy,limits.top,limits.bottom-box.height);
    if(Math.abs(left-box.left)<.001&&Math.abs(top-box.top)<.001)return false;
    const old=note.pageIndex,[x,y,w,h]=note.rects[0];
    if(surface==='notes')note.pageIndex=reader.notesPageAt(top+box.height/2,old);
    const target=pageBounds(note.pageIndex,surface);
    if(note.pageIndex===old){
      const nx=dx?normalizedLeft(target,left):x,ny=dy?(top-target.top)/target.height:y;
      note.rects=[[nx,ny,w,h]];
    }else note.rects=[[normalizedLeft(target,left),(top-target.top)/target.height,box.width/target.width,box.height/target.height]];
    return true;
  }
  function remember(event) { if(event.button!==0||event.target.closest('.card-meta-float'))return;const target=hit(readingPointer(event).clientX,readingPointer(event).clientY); if (target||reader.isTranslationTarget?.(event.target)) lastPoint={target,documentId:getDocument()?.id}; }
  function dragover(event) { if (Array.from(event.dataTransfer?.items || []).some(i=>i.kind==='file' && (!i.type || i.type==='application/octet-stream' || i.type.startsWith('image/')))) {event.preventDefault(); event.stopImmediatePropagation();} }
  function drop(event) {
    const files=transferImageFiles(event.dataTransfer); if (!files.length) return;
    event.preventDefault(); event.stopImmediatePropagation(); const target=insertionTarget(event); files.forEach(file=>insertFile(file,target).catch(onError));
  }
  workspace.viewport.addEventListener('pointerdown',remember,true); window.addEventListener('dragover',dragover,true); window.addEventListener('drop',drop,true);
  function destroy() { destroyed=true; cleanup(); workspace.viewport.removeEventListener('pointerdown',remember,true); window.removeEventListener('dragover',dragover,true); window.removeEventListener('drop',drop,true); layer.remove(); }
  function reset(){cleanup();selected=null;nodes.clear();layer.replaceChildren();}
  return {render,renderOne,nudge,node:id=>nodes.get(id),select,cancel,reset,insertionTarget,prepareInsertion,insertFile,destroy};
}
