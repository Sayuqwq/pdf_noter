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
  const {left, top} = workspace.sheet.getBoundingClientRect();
  return {left, top, scale:workspace.ratio() * workspace.canvasScale};
}

// Keep the same grab point as either the pointer or the camera moves. The
// result is in sheet units and remains independent of native scroll offsets.
export function boardDragDelta(start, point, before, now) {
  return {
    x:point.axis === 'y' ? 0 : (point.clientX-now.left)/now.scale - (start.clientX-before.left)/before.scale,
    y:point.axis === 'x' ? 0 : (point.clientY-now.top)/now.scale - (start.clientY-before.top)/before.scale
  };
}

// Hit-testing also needs the constrained pointer in current client pixels.
export function boardDragPoint(start, point, before, now) {
  if (!point.axis) return point;
  return {clientX:point.axis==='y' ? now.left+(start.clientX-before.left)*now.scale/before.scale : point.clientX,
    clientY:point.axis==='x' ? now.top+(start.clientY-before.top)*now.scale/before.scale : point.clientY,axis:point.axis};
}
