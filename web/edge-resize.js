import {readingPointer} from './view-rotation.js';
// All distances here are live client pixels. The dead zone starts at the
// actual paper edge, even when a control has an inset or the handle protrudes.
const paperOverrun = 200;
const clamp = (value, low, high) => Math.max(low, Math.min(high, value));

// Only relative input lost at a screen edge is added to the pointer. Keep the
// screen coordinate where it stalled so ordinary inward travel unwinds it.
export function createResizeTravel(start, direction) {
  function axis(sign, cursor) {
    return {sign, peak:sign*cursor, wall:Infinity, offset:0};
  }
  const x = axis(Number(direction.includes('e')) - Number(direction.includes('w')), readingPointer(start).clientX);
  const y = axis(Number(direction.includes('s')) - Number(direction.includes('n')), readingPointer(start).clientY);
  function add(travel, distance, scale) {
    if (!distance) return;
    travel.wall = travel.peak;
    travel.offset += distance / scale;
  }
  function observe(travel, cursor) {
    travel.peak = Math.max(travel.peak, travel.sign * cursor);
    // The native packet can arrive before Chromium delivers the pointer's
    // last ordinary move onto the wall. That move still belongs to the grip.
    if (Number.isFinite(travel.wall)) travel.wall = travel.peak;
  }
  return {
    x, y, hasRawMotion:false,
    observe(point) {
      observe(x, readingPointer(point).clientX);
      observe(y, readingPointer(point).clientY);
    },
    addScreenMotion(dx, dy, scale) {
      add(x, dx, scale);
      add(y, dy, scale);
      this.hasRawMotion = true;
    }
  };
}

function resizeAxis(start, end, delta, min, max, paperEdge, cursor, minimum, sign, travel, scale) {
  const originalSize = end - start;
  if (!sign) {
    return {size: originalSize, wanted: originalSize, capacity: originalSize, place: () => [start, end]};
  }

  // In this coordinate system, dragging outwards always increases the value.
  const low = sign > 0 ? min : -max;
  const high = sign > 0 ? max : -min;
  const opposite = clamp(sign > 0 ? start : -end, low, Math.max(low, high - minimum));
  const extra = (travel?.offset ?? 0) * scale;
  const virtualCursor = sign * cursor + extra;
  const screenPush = Math.max(0, virtualCursor - (travel?.wall ?? Infinity));
  const wantedEdge = (sign > 0 ? end : -start) + sign * delta + extra - screenPush;
  const draggedEdge = clamp(wantedEdge, Math.min(high, opposite + minimum), high);
  const pagePush = wantedEdge >= high ? Math.max(0, virtualCursor - screenPush - sign * paperEdge - paperOverrun) : 0;
  const requested = pagePush + screenPush;
  const extension = Math.min(opposite - low, requested);
  // A fully stretched control has no room to absorb more travel. Discard it
  // here so the first inward pixel, even after a long push, moves the far side.
  if (travel && requested > extension) travel.offset -= (requested - extension) / scale;
  const limit = extension > 0 ? draggedEdge : high;
  return {
    reversed:extension>0,
    size: draggedEdge - opposite + extension,
    wanted: wantedEdge - opposite + screenPush,
    capacity: limit - opposite + extension,
    place(size) {
      const near = Math.min(limit, opposite + size);
      const far = near - size;
      return sign > 0 ? [far, near] : [-near, -far];
    }
  };
}

export function resizeAtEdge({box,delta,direction,bounds,paper=bounds,point,minWidth,minHeight,maxHeight=Infinity,travel,scale=1,aspect=0,snap}) {
  const sx = Number(direction.includes('e')) - Number(direction.includes('w'));
  const sy = Number(direction.includes('s')) - Number(direction.includes('n'));
  const x = resizeAxis(box.left, box.right, delta.x, bounds.left, bounds.right,
    sx > 0 ? paper.right : paper.left, readingPointer(point).clientX, minWidth, sx, travel?.x, scale);
  const y = resizeAxis(box.top, box.bottom, delta.y, bounds.top, bounds.bottom,
    sy > 0 ? paper.bottom : paper.top, readingPointer(point).clientY, minHeight, sy, travel?.y, scale);
  let width = x.size, height = Math.min(y.size, maxHeight);
  if (aspect > 0 && sx && sy) {
    const wantedWidth = Math.max(minWidth, minHeight * aspect, (x.wanted + y.wanted * aspect) / 2);
    width = Math.min(x.capacity, y.capacity * aspect, wantedWidth);
    height = width / aspect;
  }
  const [left, right] = x.place(width);
  const [top, bottom] = y.place(height);
  const result={left,right,top,bottom,width:right-left,height:bottom-top};
  if(!snap)return result;
  const edges={x:sx?((sx>0)!==!!x.reversed?'right':'left'):null,
    y:sy?((sy>0)!==!!y.reversed?'bottom':'top'):null};
  return snap(result,{edges,bounds,minWidth,minHeight,maxHeight,aspect:sx&&sy?aspect:0});
}

export function reprojectSheetBox(start, before, now) {
  const factor = now.scale / before.scale;
  const x = value => now.left + (value - before.left) * factor;
  const y = value => now.top + (value - before.top) * factor;
  return {left:x(start.left), right:x(start.right), top:y(start.top), bottom:y(start.bottom)};
}

// Reproject both the original object and the grab point after pan or zoom.
export function resizeOnSheet(start,grip,before,now,options) {
  const box = reprojectSheetBox(start, before, now);
  const factor = now.scale / before.scale;
  const point=readingPointer(options.point),origin=readingPointer(grip);
  const delta = {x:point.clientX - box.left - (origin.clientX-start.left)*factor,
    y:point.clientY - box.top - (origin.clientY-start.top)*factor};
  return resizeAtEdge({...options, box, delta, scale:now.scale});
}
