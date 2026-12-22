import {readingBounds,readingPointer} from './view-rotation.js';
// The notes board is continuous in each lane. A caption can be dragged well
// beyond its reference page while the source mark stays on that page.
export function boardPageAtY(reader, y, reference) {
  if (!reader.pages[reference] || !Number.isFinite(y)) return null;
  const stride = reader.readingMode === 'double' ? 2 : 1;
  const first = reference % stride;
  let lo = 0, hi = Math.floor((reader.pages.length - 1 - first) / stride);
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const a = reader.pages[first + mid * stride].layoutBox;
    const b = reader.pages[first + (mid + 1) * stride].layoutBox;
    if (y < (a.top + a.height + b.top) / 2) hi = mid;
    else lo = mid + 1;
  }
  return first + lo * stride;
}

export function cardPlacementPage(reader, note) {
  const index = note.cardPageIndex ?? note.pageIndex;
  const reference = reader.pages[index];
  if (!reference?.layoutBox || !Number.isFinite(note.position?.y)) return index;
  return boardPageAtY(reader, reference.layoutBox.top + note.position.y * reader.getPageScale(index), index);
}

export function boardTransform(workspace) {
  const {left, top} = readingBounds(workspace.sheet);
  return {left, top, scale:workspace.ratio() * workspace.canvasScale};
}

export const BOARD_SIDE_MARGIN = 12;

// The stored position is the top-left anchor. A tall caption can extend
// below its anchor's limit. All three insets are measured on the board.
export function boardControlLimits(lane, width, unit = 1) {
  const left = lane.left + BOARD_SIDE_MARGIN * unit;
  const top = lane.top + 6 * unit;
  return {left, right:Math.max(left, lane.right - BOARD_SIDE_MARGIN * unit - width),
    top, bottom:Math.max(top, lane.bottom - 80 * unit)};
}

export function boardEnvelope(boxes) {
  let left=Infinity,right=-Infinity,top=Infinity,bottom=-Infinity;
  for(const box of boxes){
    left=Math.min(left,box.left);right=Math.max(right,box.right);
    top=Math.min(top,box.top);bottom=Math.max(bottom,box.bottom);
  }
  return {left,right,top,bottom};
}

// A fully visible span stops at the viewport edge. Once clipped on an axis,
// the group can nudge both ways on that axis, up to the notes lane's limits.
export function boardNudgeDelta(box,view,x,y,scale) {
  const tolerance=scale/64;
  function step(delta,startRoom,endRoom) {
    if(!delta||Math.min(startRoom,endRoom)<-tolerance)return delta;
    const room=delta<0?startRoom:endRoom;
    return room<=tolerance?0:Math.sign(delta)*Math.min(Math.abs(delta),room);
  }
  return {x:step(x,box.left-view.left,view.right-box.right),
    y:step(y,box.top-view.top,view.bottom-box.bottom)};
}

// Keep the same grab point as either the pointer or the camera moves. The
// result is in sheet units and remains independent of native scroll offsets.
export function boardDragDelta(start, point, before, now) {
  const origin=readingPointer(start), cursor=readingPointer(point);
  return {
    x:point.axis === 'y' ? 0 : (cursor.clientX-now.left)/now.scale - (origin.clientX-before.left)/before.scale,
    y:point.axis === 'x' ? 0 : (cursor.clientY-now.top)/now.scale - (origin.clientY-before.top)/before.scale
  };
}

// Hit-testing also needs the constrained pointer in current client pixels.
export function boardDragPoint(start, point, before, now) {
  if (!point.axis) return point;
  const origin=readingPointer(start), cursor=readingPointer(point);
  return {clientX:point.axis==='y' ? now.left+(origin.clientX-before.left)*now.scale/before.scale : cursor.clientX,
    clientY:point.axis==='x' ? now.top+(origin.clientY-before.top)*now.scale/before.scale : cursor.clientY,axis:point.axis};
}
