// Geometry inside the scrollport uses the document's reading axes. Native DOM
// hit tests and fixed UI use screen axes. A quarter turn has an exact inverse.
let turns = 0;
export const viewTurns = () => turns;
export function setViewTurns(value) { turns = ((value % 4) + 4) % 4; }

export function turnVector(x,y,q) {
  switch(q & 3) {
    case 1:return {x:-y,y:x};
    case 2:return {x:-x,y:-y};
    case 3:return {x:y,y:-x};
    default:return {x,y};
  }
}
export function toScreen(x,y) { return turnVector(x,y,turns); }
export function toReading(x,y) { return turnVector(x,y,-turns); }
function turnRect(r,q) {
  if(!r || !(q & 3))return r;
  const a=turnVector(r.left,r.top,q), b=turnVector(r.right??r.left+r.width,r.bottom??r.top+r.height,q);
  const left=Math.min(a.x,b.x),top=Math.min(a.y,b.y),right=Math.max(a.x,b.x),bottom=Math.max(a.y,b.y);
  return {x:left,y:top,left,top,right,bottom,width:right-left,height:bottom-top};
}
export const screenRect = r => turnRect(r,turns);
export const readingRect = r => turnRect(r,-turns);
// Detached measurement nodes and body-level popovers remain upright.
function isOnSheet(target) {
  let node=target.commonAncestorContainer??target;
  if(node.nodeType===3)node=node.parentElement;
  while(node) {
    if(node.closest?.('#canvas-viewport'))return true;
    node=node.getRootNode?.()?.host;
  }
  return false;
}
export function readingBounds(target) {
  if(!target)return undefined;
  const rect=target.getBoundingClientRect();
  return turns&&isOnSheet(target)?readingRect(rect):rect;
}
export function readingFragments(range) {
  const rects=range.getClientRects();
  return turns&&isOnSheet(range)?Array.from(rects,readingRect):rects;
}
// Stored gesture samples are already in reading axes. Convert native events
// once at the point where their coordinates enter a geometry calculation.
let lastEvent, lastTurns, lastPoint;
export function readingPointer(p) {
  if(!turns || !(globalThis.MouseEvent && p instanceof MouseEvent))return p;
  if(p===lastEvent && turns===lastTurns)return lastPoint;
  lastEvent=p;lastTurns=turns;
  return lastPoint=readingClient(p);
}
export function screenEdge(edge) {
  const d=toScreen(Number(edge.includes('e'))-Number(edge.includes('w')),Number(edge.includes('s'))-Number(edge.includes('n')));
  return (d.y<0?'n':d.y>0?'s':'')+(d.x<0?'w':d.x>0?'e':'');
}

export function readingClient(p) {
  const {x,y}=toReading(p.clientX,p.clientY);
  return {clientX:x,clientY:y};
}
export function readingToSvg(svg) {
  const inverse=svg.getScreenCTM()?.inverse();
  return inverse&&turns?inverse.rotate(turns*90):inverse;
}
