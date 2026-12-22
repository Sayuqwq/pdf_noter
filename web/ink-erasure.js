import {bezierPathData} from './pen-path.js';

// Ink geometry is in rotated-page points; persisted path points are normalized.
const SVG_NS = 'http://www.w3.org/2000/svg';
const TILE_PIXELS = 512;
let maskSequence = 0;
let scratchCanvas;
// Records are immutable document snapshots. Cache the expensive point-space
// conversion by identity; replacing a record (undo/edit) naturally invalidates it.
const pathCache = new WeakMap(), renderCache = new WeakMap();

function pageSize(geometry) {
  const width = Number(geometry?.width), height = Number(geometry?.height);
  return width > 0 && height > 0 && Number.isFinite(width) && Number.isFinite(height) ? { width, height } : null;
}

function pathsFor(records, size, defaultWidth = 2) {
  const paths = [];
  for (const record of records || []) {
    const cached = pathCache.get(record);
    if (cached && cached.width === size.width && cached.height === size.height && cached.defaultWidth === defaultWidth) {
      if (cached.path) paths.push(cached.path);
      continue;
    }
    const width = Number(record.width ?? defaultWidth);
    if (!(width > 0) || !Number.isFinite(width)) continue;
    const points = [];
    for (const point of record.points || []) {
      if (!Array.isArray(point) || !Number.isFinite(point[0]) || !Number.isFinite(point[1])) continue;
      const x = point[0] * size.width, y = point[1] * size.height;
      const previous=points.at(-1);
      if (Number.isFinite(x) && Number.isFinite(y) && (!previous||x!==previous[0]||y!==previous[1])) points.push([x, y]);
    }
    const path = points.length ? { points, width, color: record.color } : null;
    if (path) {
      const knots = record.bezierKnots;
      if (Array.isArray(knots) && knots.length >= 3 && knots.length <= 100_000 &&
          knots.every(p => Array.isArray(p) && p.length === 2 && p.every(v => Number.isFinite(v) && v >= 0 && v <= 1))) {
        path.d = bezierPathData(knots, size);
      }
      path.inside = points.every(([x, y]) => x >= 0 && y >= 0 && x <= size.width && y <= size.height);
      paths.push(path);
    }
    pathCache.set(record, { width: size.width, height: size.height, defaultWidth, path });
  }
  return paths;
}

function pointDistanceSquared(point, a, b) {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const lengthSquared = dx * dx + dy * dy;
  const t = lengthSquared ? Math.max(0, Math.min(1, ((point[0] - a[0]) * dx + (point[1] - a[1]) * dy) / lengthSquared)) : 0;
  return (point[0] - a[0] - t * dx) ** 2 + (point[1] - a[1] - t * dy) ** 2;
}

/** Squared minimum distance between closed segments, including dots. */
export function segmentDistanceSquared(a, b, c, d) {
  const abx = b[0] - a[0], aby = b[1] - a[1], cdx = d[0] - c[0], cdy = d[1] - c[1];
  const denominator = abx * cdy - aby * cdx;
  if (denominator) {
    const acx = c[0] - a[0], acy = c[1] - a[1];
    const t = (acx * cdy - acy * cdx) / denominator;
    const u = (acx * aby - acy * abx) / denominator;
    if (t >= 0 && t <= 1 && u >= 0 && u <= 1) return 0;
  }
  return Math.min(pointDistanceSquared(a, c, d), pointDistanceSquared(b, c, d), pointDistanceSquared(c, a, b), pointDistanceSquared(d, a, b));
}

function segments(path, callback) {
  if (path.points.length === 1) return callback(path.points[0], path.points[0]);
  for (let index = 1; index < path.points.length; index++) if (callback(path.points[index - 1], path.points[index])) return true;
  return false;
}

function bounds(paths, size) {
  let left = size.width, top = size.height, right = 0, bottom = 0;
  for (const path of paths) for (const [x, y] of path.points) {
    left = Math.min(left, x - path.width / 2); top = Math.min(top, y - path.width / 2);
    right = Math.max(right, x + path.width / 2); bottom = Math.max(bottom, y + path.width / 2);
  }
  left = Math.max(0, left); top = Math.max(0, top);
  right = Math.min(size.width, right); bottom = Math.min(size.height, bottom);
  return right > left && bottom > top ? { x: left, y: top, width: right - left, height: bottom - top } : null;
}

/** Conservative painted bounds, clipped to the page, before erasures. */
export function inkBounds(note, geometry) {
  const size = pageSize(geometry);
  return size ? bounds(pathsFor(note?.strokes, size), size) : null;
}

function intersection(a, b) {
  if (!a || !b) return null;
  const x = Math.max(a.x, b.x), y = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.width, b.x + b.width), bottom = Math.min(a.y + a.height, b.y + b.height);
  return right > x && bottom > y ? { x, y, width: right - x, height: bottom - y } : null;
}

function capsulePathsHit(strokes, probes) {
  return strokes.some(stroke => probes.some(probe => {
    const radiusSquared = ((stroke.width + probe.width) / 2) ** 2;
    return segments(stroke, (a, b) => segments(probe, (c, d) => segmentDistanceSquared(a, b, c, d) <= radiusSquared));
  }));
}

// A segment capsule is convex. If both endpoints, including their stroke
// radius, fit one eraser capsule, its complete painted segment is covered.
function whollyCovered(path, erasures) {
  return !segments(path, (a, b) => !erasures.some(eraser => {
    if (eraser.width < path.width) return false;
    const marginSquared = ((eraser.width - path.width) / 2) ** 2;
    return segments(eraser, (c, d) => pointDistanceSquared(a, c, d) <= marginSquared && pointDistanceSquared(b, c, d) <= marginSquared);
  }));
}

// A round cap or join with half a PDF point of untouched interior is at
// least four pixels across at the coverage test's lowest resolution. A
// witness proves that the stroke survives without painting the whole path.
function hasVisibleSample(path,erasures,size){
  if(path.width<1)return false;
  const points=path.points;
  for(const p of [points[0],points.at(-1),points[points.length>>1]]){
    if(p[0]<.5||p[1]<.5||p[0]>size.width-.5||p[1]>size.height-.5)continue;
    if(!erasures.some(mask=>segments(mask,(a,b)=>pointDistanceSquared(p,a,b)<=(mask.width/2+.5)**2)))return true;
  }
  return false;
}

/** Broad phase only: prior erasures are deliberately ignored. */
export function inkBroadHit(note, geometry, points, diameter) {
  const size = pageSize(geometry);
  if (!size) return false;
  const strokes = pathsFor(note?.strokes, size), probes = pathsFor([{ points, width: diameter }], size);
  return !!intersection(bounds(strokes, size), bounds(probes, size)) && capsulePathsHit(strokes, probes);
}

function pathTouchesRect(path, rect) {
  const left = rect.x, top = rect.y, right = left + rect.width, bottom = top + rect.height;
  const inside = point => point[0] >= left && point[0] <= right && point[1] >= top && point[1] <= bottom;
  const corners = [[left, top], [right, top], [right, bottom], [left, bottom]];
  const radiusSquared = (path.width / 2) ** 2;
  return segments(path, (a, b) => inside(a) || inside(b) || corners.some((corner, index) => segmentDistanceSquared(a, b, corner, corners[(index + 1) % 4]) <= radiusSquared));
}

function paint(ctx, path) {
  ctx.beginPath();
  if (path.points.length === 1) {
    ctx.arc(path.points[0][0], path.points[0][1], path.width / 2, 0, 2 * Math.PI); ctx.fill();
  } else {
    ctx.moveTo(path.points[0][0], path.points[0][1]);
    for (let index = 1; index < path.points.length; index++) ctx.lineTo(path.points[index][0], path.points[index][1]);
    ctx.lineWidth = path.width; ctx.stroke();
  }
}

function canvasContext(width, height) {
  if (!scratchCanvas) {
    if (typeof OffscreenCanvas !== 'undefined') scratchCanvas = new OffscreenCanvas(1, 1);
    else if (typeof document !== 'undefined') scratchCanvas = document.createElement('canvas');
    else throw new Error('Visible ink hit testing requires Canvas2D');
  }
  scratchCanvas.width = width; scratchCanvas.height = height;
  return scratchCanvas.getContext('2d', { willReadFrequently: true });
}

// Subdivide before rasterizing: a diagonal sweep on a huge page never allocates
// its page-sized bounding box. Capsule pruning also skips empty quadrants.
function visiblePixels(strokes, erasures, size, probes = null) {
  if (erasures.length) {
    // For a hit probe, testing every segment of the entire stroke against
    // every historical eraser segment is unnecessary: the tiled raster below
    // already checks the visible intersection. Keep the inexpensive probe
    // coverage shortcut so a sweep wholly inside an old hole is a no-op.
    if (probes) probes = probes.filter(path => !whollyCovered(path, erasures));
    else {
      if(strokes.some(path=>hasVisibleSample(path,erasures,size)))return true;
      strokes = strokes.filter(path => !whollyCovered(path, erasures));
    }
  }
  const region = probes ? intersection(bounds(strokes, size), bounds(probes, size)) : bounds(strokes, size);
  if (!region) return false;
  if (!probes && !erasures.length) return strokes.some(path => pathTouchesRect(path, { x: 0, y: 0, ...size }));
  let minimumWidth = 1;
  for (const path of strokes) minimumWidth = Math.min(minimumWidth, path.width);
  const scale = Math.min(16, Math.max(4, 2 / minimumWidth));
  const tilePoints = (TILE_PIXELS - 2) / scale;
  const pending = [region];
  while (pending.length) {
    const tile = pending.pop();
    const localStrokes = strokes.filter(path => pathTouchesRect(path, tile));
    if (!localStrokes.length || (probes && !probes.some(path => pathTouchesRect(path, tile)))) continue;
    if (tile.width > tilePoints || tile.height > tilePoints) {
      if (tile.width >= tile.height) {
        const half = tile.width / 2;
        pending.push({ ...tile, width: half }, { ...tile, x: tile.x + half, width: tile.width - half });
      } else {
        const half = tile.height / 2;
        pending.push({ ...tile, height: half }, { ...tile, y: tile.y + half, height: tile.height - half });
      }
      continue;
    }
    const pixelWidth = Math.ceil(tile.width * scale) + 2, pixelHeight = Math.ceil(tile.height * scale) + 2;
    const ctx = canvasContext(pixelWidth, pixelHeight);
    ctx.setTransform(scale, 0, 0, scale, 1 - tile.x * scale, 1 - tile.y * scale);
    ctx.beginPath(); ctx.rect(tile.x, tile.y, tile.width, tile.height); ctx.clip();
    ctx.lineCap = 'round'; ctx.lineJoin = 'round'; ctx.strokeStyle = '#fff'; ctx.fillStyle = '#fff';
    for (const path of localStrokes) paint(ctx, path);
    ctx.globalCompositeOperation = 'destination-out';
    for (const path of erasures) if (pathTouchesRect(path, tile)) paint(ctx, path);
    // Threshold the visible coverage before applying a probe. This avoids
    // treating the antialiased fringe of an existing hole as fresh ink.
    const pixels = ctx.getImageData(0, 0, pixelWidth, pixelHeight);
    if (!probes) {
      for (let index = 3; index < pixels.data.length; index += 4) if (pixels.data[index] >= 128) return true;
      continue;
    }
    ctx.globalCompositeOperation = 'copy';
    ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, pixelWidth, pixelHeight);
    ctx.setTransform(scale, 0, 0, scale, 1 - tile.x * scale, 1 - tile.y * scale);
    ctx.globalCompositeOperation = 'source-over';
    for (const path of probes) if (pathTouchesRect(path, tile)) paint(ctx, path);
    const probePixels = ctx.getImageData(0, 0, pixelWidth, pixelHeight).data;
    for (let index = 3; index < pixels.data.length; index += 4) if (pixels.data[index] >= 128 && probePixels[index] >= 128) return true;
  }
  return false;
}

/** True only when the swept circular eraser touches currently visible ink. */
export function inkHit(note, geometry, points, diameter) {
  const size = pageSize(geometry);
  if (!size) return false;
  const strokes = pathsFor(note?.strokes, size), probes = pathsFor([{ points, width: diameter }], size);
  if (!intersection(bounds(strokes, size), bounds(probes, size))) return false;
  if (!capsulePathsHit(strokes, probes)) return false;
  // A substantial intersection of two in-page capsules is visible without a
  // Canvas readback. Retain raster testing at clipped/tangential boundaries and
  // whenever old erasure holes can affect the answer.
  if (!note?.erasures?.length && strokes.some(stroke => stroke.inside && probes.some(probe => probe.inside &&
    segments(stroke, (a, b) => segments(probe, (c, d) =>
      segmentDistanceSquared(a, b, c, d) < Math.max(0, (stroke.width + probe.width) / 2 - .5) ** 2))))) return true;
  return visiblePixels(strokes, pathsFor(note?.erasures, size), size, probes);
}

/** Does not mutate the note; useful for removing completely erased objects. */
export function inkHasVisiblePixels(note, geometry) {
  const size = pageSize(geometry);
  return !!size && visiblePixels(pathsFor(note?.strokes, size), pathsFor(note?.erasures, size), size);
}

function svgElement(doc, tag, attributes) {
  const element = doc.createElementNS(SVG_NS, tag);
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, String(value));
  return element;
}

function pathAttributes(path, color) {
  return path.points.length === 1 ? { cx: path.points[0][0], cy: path.points[0][1], r: path.width / 2, fill: color } :
    { points: path.points.map(point => `${point[0]},${point[1]}`).join(' '), stroke: color, 'stroke-width': path.width, fill: 'none', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' };
}
function svgPath(doc, path, color) {
  if (path.d) return svgElement(doc, 'path', {d: path.d, stroke: color, 'stroke-width': path.width,
    fill: 'none', 'stroke-linecap': 'round', 'stroke-linejoin': 'round'});
  return svgElement(doc, path.points.length === 1 ? 'circle' : 'polyline', pathAttributes(path, color));
}

/** Append safe DOM nodes; IDs and SVG markup never derive from note text. */
export function appendInk(svg, note, geometry, fallbackColor = '#222') {
  const size = pageSize(geometry);
  const group = svgElement(svg.ownerDocument, 'g', { 'pointer-events': 'none' });
  if (!size) { svg.append(group); return group; }
  const doc = svg.ownerDocument, erasures = pathsFor(note?.erasures, size);
  if (erasures.length) {
    const id = `pdf-noter-ink-mask-${++maskSequence}`;
    const defs = svgElement(doc, 'defs', {});
    // Avoid a page-sized GPU mask for each small ink object. Include a small
    // margin around the painted bounds for antialiased stroke edges.
    const painted = bounds(pathsFor(note?.strokes, size), size);
    const x = painted ? Math.max(0, painted.x - 1) : 0;
    const y = painted ? Math.max(0, painted.y - 1) : 0;
    const area = painted ? { x, y, width: Math.min(size.width, painted.x + painted.width + 1) - x,
      height: Math.min(size.height, painted.y + painted.height + 1) - y } : { x: 0, y: 0, ...size };
    const mask = svgElement(doc, 'mask', { id, maskUnits: 'userSpaceOnUse', maskContentUnits: 'userSpaceOnUse', ...area, 'mask-type': 'luminance', 'pointer-events': 'none' });
    mask.append(svgElement(doc, 'rect', { ...area, fill: '#fff' }));
    for (const path of erasures) mask.append(svgPath(doc, path, '#000'));
    defs.append(mask); svg.append(defs); group.setAttribute('mask', `url(#${id})`);
  }
  for (const path of pathsFor(note?.strokes, size)) group.append(svgPath(doc, path, path.color || note.color || fallbackColor));
  svg.append(group);
  return group;
}

/** Keep the base stroke DOM and previous masks resident throughout a gesture. */
export function updateInk(svg, note, geometry, fallbackColor = '#222') {
  const size = pageSize(geometry);
  let state = renderCache.get(svg);
  if (!size || !state || state.strokes !== note.strokes || state.ai !== !!note.ai || state.color !== (note.color || fallbackColor) ||
      state.width !== size.width || state.height !== size.height) {
    svg.replaceChildren();
    const group = appendInk(svg, { ...note, erasures: [] }, geometry, fallbackColor);
    if (!size) { renderCache.delete(svg); return; }
    if(note.ai && note.rects?.[0]){
      const [x,y,width,height]=note.rects[0];
      svg.prepend(svgElement(svg.ownerDocument,'rect',{'class':'ai-ink-bounds',x:x*size.width,y:y*size.height,
        width:width*size.width,height:height*size.height,'pointer-events':'none'}));
    }
    state = { group, strokes: note.strokes, ai:!!note.ai, color: note.color || fallbackColor, ...size, records: [], nodes: [] };
    renderCache.set(svg, state);
  }
  const records = note.erasures || [];
  if (!records.length) {
    if (state.mask) { state.defs.remove(); state.group.removeAttribute('mask'); state.mask = null; }
    state.records = []; state.nodes = []; return;
  }
  if (!state.mask) {
    const doc = svg.ownerDocument, id = `pdf-noter-ink-mask-${++maskSequence}`;
    const painted = inkBounds(note, size);
    const x = painted ? Math.max(0, painted.x - 1) : 0, y = painted ? Math.max(0, painted.y - 1) : 0;
    const area = painted ? { x, y, width: Math.min(size.width, painted.x + painted.width + 1) - x,
      height: Math.min(size.height, painted.y + painted.height + 1) - y } : { x: 0, y: 0, ...size };
    state.defs = svgElement(doc, 'defs', {});
    state.mask = svgElement(doc, 'mask', { id, maskUnits: 'userSpaceOnUse', maskContentUnits: 'userSpaceOnUse', ...area,
      'mask-type': 'luminance', 'pointer-events': 'none' });
    state.mask.append(svgElement(doc, 'rect', { ...area, fill: '#fff' }));
    state.defs.append(state.mask); svg.append(state.defs); state.group.setAttribute('mask', `url(#${id})`);
  }
  for (let i = 0; i < records.length; i++) {
    if (state.records[i] === records[i]) continue;
    const path = pathsFor([records[i]], size)[0], old = state.nodes[i];
    if (!path) { old?.remove(); state.nodes[i] = null; continue; }
    const tag = path.points.length === 1 ? 'circle' : 'polyline';
    // Changing only this path avoids rebuilding every original stroke and all
    // historical masks. Reuse its element as well when dot/polyline is unchanged.
    if (old && old.tagName === tag) {
      for (const [name, value] of Object.entries(pathAttributes(path, '#000'))) old.setAttribute(name, String(value));
    } else { old?.remove(); const next = svgPath(svg.ownerDocument, path, '#000'); state.mask.append(next); state.nodes[i] = next; }
  }
  for (let i = records.length; i < state.nodes.length; i++) state.nodes[i]?.remove();
  state.nodes.length = records.length; state.records = records.slice();
}
