import {axisGesture} from './object-movement.js';
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
const copyRects = rects => rects.map(rect => [...rect]);
const union = rects => {
  const left = Math.min(...rects.map(r => r[0])), top = Math.min(...rects.map(r => r[1]));
  const right = Math.max(...rects.map(r => r[0] + r[2])), bottom = Math.max(...rects.map(r => r[1] + r[3]));
  return {left, top, right, bottom, width:right-left, height:bottom-top};
};

/** Edit the selected region in normalized coordinates of its visible, rotated page. */
export function createRegionControls({workspace, reader, getNotes, getSelected, beforeGesture, onPreview = () => {}, onCommit = () => {}, onCancel = () => {}}) {
  const layer = document.createElement('div'); layer.className = 'region-controls';
  const box = document.createElement('div'); box.className = 'region-control-box'; box.hidden = true; layer.append(box);
  for (const side of ['n','e','s','w']) {
    const edge = document.createElement('div'); edge.className = `region-edge region-edge-${side}`; edge.dataset.action = 'move'; box.append(edge);
  }
  for (const direction of ['n','ne','e','se','s','sw','w','nw']) {
    const handle = document.createElement('div'); handle.className = `region-handle region-handle-${direction}`; handle.dataset.action = direction; handle.setAttribute('aria-label', `调整区域 ${direction}`); box.append(handle);
  }
  workspace.sheet.append(layer); let gesture = null, destroyed = false;
  function selectedNote() {
    const selected = getSelected();
    const id = typeof selected === 'object' ? selected?.id : selected;
    return id && getNotes().find(note => note.id === id && note.type === 'region' && note.rects?.length);
  }
  function layout(note) {
    const page = note && reader.getPageClientRect(note.pageIndex);
    if (!page || !page.width || !page.height || !note.rects?.length || reader.isTranslatedPage?.(note.pageIndex)) { box.hidden = true; return; }
    const sheet = workspace.sheet.getBoundingClientRect();
    const b = union(note.rects), scale = workspace.ratio() * workspace.canvasScale;
    if (!(scale > 0) || !(b.width > 0) || !(b.height > 0)) { box.hidden = true; return; }
    box.hidden = false; box.dataset.id = note.id;
    Object.assign(box.style, {left:`${(page.left+b.left*page.width-sheet.left)/scale}px`, top:`${(page.top+b.top*page.height-sheet.top)/scale}px`, width:`${b.width*page.width/scale}px`, height:`${b.height*page.height/scale}px`});
    box.style.setProperty('--region-hit', `${12/scale}px`); box.style.setProperty('--region-line', `${1.5/scale}px`);
  }
  let frame=0,point=null;
  function queue(p){point=p;if(!frame)frame=requestAnimationFrame(()=>{frame=0;if(gesture)applyUpdate(point);});}
  function render() { if (destroyed) return; layout(gesture?.preview || selectedNote()); }
  function start(event) {
    const action = event.target.dataset.action;
    if (event.button !== 0 || !action || gesture) return;
    event.preventDefault(); event.stopPropagation();
    let note = selectedNote(); if (!note || reader.isTranslatedPage?.(note.pageIndex) || beforeGesture?.() === false) return;
    note = selectedNote(); const page = note && reader.getPageClientRect(note.pageIndex), geometry = note && reader.pages[note.pageIndex]?.geometry;
    if (!page || !page.width || !page.height || !geometry || !note.rects?.length) return;
    const rects = copyRects(note.rects), bounds = union(rects);
    if (!(bounds.width > 0 && bounds.height > 0)) return;
    gesture = {note, rects, bounds, action, pointer:event.pointerId, target:event.target, x:event.clientX, y:event.clientY, page, minWidth:Math.min(1,4/geometry.width), minHeight:Math.min(1,4/geometry.height)};
    gesture.preview={...note,rects};
    if(action==='move'){
      gesture.axis=axisGesture(event,queue);
      gesture.untrack=workspace.trackObjectDrag?.(event,update,finish);
    }
    event.target.setPointerCapture(event.pointerId);
  }
  function update(event) {
    const g = gesture; if (!g || event.pointerId !== g.pointer) return;
    queue(g.axis?g.axis.point(event):event);
  }
  function applyUpdate(event){const g=gesture;if(!g)return;
    const page = reader.getPageClientRect(g.note.pageIndex) || g.page;
    // Recompute against the original page origin so scrolling during a drag is reflected.
    const dx = event.axis==='y'?0:(event.clientX-page.left)/page.width-(g.x-g.page.left)/g.page.width;
    const dy = event.axis==='x'?0:(event.clientY-page.top)/page.height-(g.y-g.page.top)/g.page.height;
    const a = g.bounds; let {left, right, top, bottom} = a;
    if (g.action === 'move') {
      left = clamp(a.left+dx, 0, 1-a.width); right = left+a.width;
      top = clamp(a.top+dy, 0, 1-a.height); bottom = top+a.height;
    } else {
      // An older annotation can be smaller than the editing minimum and touch
      // a page edge; keep the fixed edge in a range that permits 4 points.
      if (g.action.includes('w')) right = Math.max(right, g.minWidth);
      if (g.action.includes('e')) left = Math.min(left, 1-g.minWidth);
      if (g.action.includes('n')) bottom = Math.max(bottom, g.minHeight);
      if (g.action.includes('s')) top = Math.min(top, 1-g.minHeight);
      if (g.action.includes('w')) left = clamp(a.left+dx, 0, right-g.minWidth);
      if (g.action.includes('e')) right = clamp(a.right+dx, left+g.minWidth, 1);
      if (g.action.includes('n')) top = clamp(a.top+dy, 0, bottom-g.minHeight);
      if (g.action.includes('s')) bottom = clamp(a.bottom+dy, top+g.minHeight, 1);
    }
    const sx = (right-left)/a.width, sy = (bottom-top)/a.height;
    g.preview.rects = g.rects.map(([x,y,w,h]) => [left+(x-a.left)*sx, top+(y-a.top)*sy, w*sx, h*sy]);
    layout(g.preview); onPreview(g.preview);
  }
  function cleanup() {
    const g = gesture; if (!g) return null; gesture = null;g.untrack?.();g.axis?.close();cancelAnimationFrame(frame);frame=0;point=null;
    if (g.target.hasPointerCapture(g.pointer)) { try { g.target.releasePointerCapture(g.pointer); } catch {} }
    return g;
  }
  function cancel() {
    const g = cleanup(); if (!g) return;
    onCancel(g.note); render();
  }
  function finish(event) {
    if (!gesture || event.pointerId !== gesture.pointer) return;
    event.preventDefault(); event.stopPropagation();applyUpdate(gesture.axis?gesture.axis.point(event):event);
    const g = cleanup(), changed = g.preview.rects.some((rect,i) => rect.some((v,j) => Math.abs(v-g.rects[i][j]) > 1e-9));
    if (changed) {g.note.rects=g.preview.rects;onCommit(g.note,copyRects(g.rects));}
    render();
  }
  function keydown(event) { if (gesture && event.key === 'Escape' && !event.isComposing && event.keyCode !== 229) cancel(); }
  function pointercancel(event) { if (gesture && event.pointerId === gesture.pointer) cancel(); }
  box.addEventListener('pointerdown', start); box.addEventListener('pointermove', update); box.addEventListener('pointerup', finish); box.addEventListener('pointercancel', pointercancel); box.addEventListener('lostpointercapture', pointercancel);
  box.addEventListener('click', event => { event.preventDefault(); event.stopPropagation(); });
  window.addEventListener('keydown', keydown, true);
  function destroy() { if (destroyed) return; cancel(); destroyed = true; window.removeEventListener('keydown', keydown, true); layer.remove(); }
  return {render,preview:layout, cancel, destroy,get editingId(){return gesture?.note?.id;}};
}
