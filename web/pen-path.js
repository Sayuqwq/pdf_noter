const FLATNESS_POINTS = 0.025;
const MAX_POINTS = 100_000;
const SAMPLE_WINDOW = 128;
const OVERLAP = 16;
const AXIS_SNAP_TANGENT = Math.tan(5 * Math.PI / 180);

function pointLimitError() {
  return new Error('这笔笔迹的采样点过多，请分成几笔绘制。');
}

function normalizedPoint([x, y]) {
  if (!(Number.isFinite(x) && x >= 0 && x <= 1 && Number.isFinite(y) && y >= 0 && y <= 1)) {
    throw new Error('笔迹采样点超出页面范围。');
  }
  return [x, y];
}

function midpoint([ax, ay], [bx, by]) {
  return [(ax + bx) / 2, (ay + by) / 2];
}

function interpolate(a, b, t) {
  return a + (b - a) * t;
}

function isReversal(before, at, after, width, height) {
  const ax = (at[0] - before[0]) * width, ay = (at[1] - before[1]) * height;
  const bx = (after[0] - at[0]) * width, by = (after[1] - at[1]) * height;
  const a = Math.hypot(ax, ay), b = Math.hypot(bx, by);
  if (!a || !b) return false; // Repeated control at an intentional cusp.
  return (ax / a) * (bx / b) + (ay / a) * (by / b) <= -0.98;
}

function joinKnots(before, at, next, size, emit) {
  const end = midpoint(at, next);
  if (!before || isReversal(before, at, next, size.width, size.height)) {
    if (before) emit(at);
    emit(end);
  } else {
    emit(end, at);
  }
}

function visitSpans(knots, size, emit) {
  for (let i = 1; i < knots.length; i++) joinKnots(knots[i-2], knots[i-1], knots[i], size, emit);
}

function svgPoint([x, y], {width, height}) {
  return `${x * width},${y * height}`;
}

function spanCommand(end, control, size) {
  return control ? ` Q${svgPoint(control, size)} ${svgPoint(end, size)}` : ` L${svgPoint(end, size)}`;
}

export function bezierPathData(knots, size) {
  let path = `M${svgPoint(knots[0], size)}`;
  visitSpans(knots, size, (end, control) => { path += spanCommand(end, control, size); });
  return path + spanCommand(knots.at(-1), null, size);
}

/** Clicked vertices stay sharp; only the provisional tail follows the mouse. */
export function createStraightPenPath(firstNormalized, { width, height }) {
  if (!(Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0)) {
    throw new Error('无法确定笔迹所在页面的尺寸。');
  }
  const points = [normalizedPoint(firstNormalized)];
  let tail = points[0];
  const svgPoint = ([x, y]) => `${x * width},${y * height}`;
  let path = `M${svgPoint(tail)}`;

  function hover(point) {
    const next = normalizedPoint(point), previous = points.at(-1);
    const dx = Math.abs(next[0] - previous[0]) * width;
    const dy = Math.abs(next[1] - previous[1]) * height;
    if (dy <= dx * AXIS_SNAP_TANGENT) next[1] = previous[1];
    else if (dx <= dy * AXIS_SNAP_TANGENT) next[0] = previous[0];
    tail = next;
    return next.slice();
  }
  function add(point) {
    const next = hover(point), last = points.at(-1);
    if (next[0] === last[0] && next[1] === last[1]) return false;
    if (points.length >= MAX_POINTS) throw pointLimitError();
    points.push(next);
    path += ` L${svgPoint(next)}`;
    return true;
  }
  return {
    add, hover,
    preview: () => `${path} L${svgPoint(tail)}`,
    finish: () => points.map(point => point.slice()),
  };
}

// Point and chord coordinates are offsets from the chord's start.
function distanceFromChord2(x, y, dx, dy, length2) {
  const t = length2 ? Math.max(0, Math.min(1, (x * dx + y * dy) / length2)) : 0;
  return (x - t * dx) ** 2 + (y - t * dy) ** 2;
}

// Approximate a Gaussian of sigma 1.8 input pixels. The offsets are distances
// along the trace, not event indices: pausing or coalescing events cannot put
// extra weight on a horizontal/vertical step of the input grid.
const weights = [48, 41, 26, 12, 4, 1];
const weightSum = weights[0]+2*weights.slice(1).reduce((a,b)=>a+b,0);

function smoothGrid(samples, viewport, from, to, first) {
  const {width,height}=viewport;
  const s=new Float64Array(samples.length);
  for(let i=1;i<samples.length;i++){
    const a=samples[i-1],b=samples[i];
    s[i]=s[i-1]+Math.hypot((b[0]-a[0])*width,(b[1]-a[1])*height);
  }
  const total=s.at(-1),stride=Math.min(1,total/8);
  function smooth(t){
    let x=0,y=0;
    for(let k=1-weights.length;k<weights.length;k++){
      let r=t+k*stride;
      // Mirror around the endpoints to preserve the entering/leaving tangent.
      const edge=r<0?samples[0]:r>total?samples.at(-1):null;
      if(r<0)r=-r;
      if(r>total)r=2*total-r;
      let lo=0,hi=s.length-1;
      while(hi-lo>1){
        const mid=(lo+hi)>>1;
        if(s[mid]<r)lo=mid;else hi=mid;
      }
      const u=(r-s[lo])/(s[hi]-s[lo]),w=weights[Math.abs(k)];
      const px=interpolate(samples[lo][0],samples[hi][0],u);
      const py=interpolate(samples[lo][1],samples[hi][1],u);
      x+=w*(edge?2*edge[0]-px:px);
      y+=w*(edge?2*edge[1]-py:py);
    }
    return [Math.max(0,Math.min(1,x/weightSum)),Math.max(0,Math.min(1,y/weightSum))];
  }
  const result=[first],length=s[to]-s[from];
  // Space controls evenly on dense input. Sparse jumps already describe the
  // shape with few points; don't multiply their cost by the display zoom.
  if(length<=3*(to-from)){
    const intervals=Math.max(2,Math.round(length/2));
    for(let i=1;i<intervals;i++)result.push(smooth(s[from]+length*i/intervals));
  }else{
    for(let i=from+1;i<to;i++)result.push(smooth(s[i]));
  }
  result.push(to===samples.length-1?samples[to]:smooth(s[to]));
  return result;
}

function visitFittedKnots(input, viewport, visit, from, first, to=input.length-1) {
  if(to<=from)return;
  let {width,height,pixelRatio=1}=viewport;
  const [x0,y0]=input[from];
  const onGrid = n => Math.abs(n - Math.round(n)) < 1e-4;
  const quantized=ratio=>input.every(([x,y])=>onGrid((x-x0)*width*ratio)&&onGrid((y-y0)*height*ratio));
  // At 150% Windows display scaling one hardware pixel may arrive as 2/3
  // of a CSS pixel. Do not misclassify those samples as a precision pen.
  let fine=false;
  if((viewport.pen||pixelRatio>1)&&!quantized(1)){
    if(pixelRatio>1&&quantized(pixelRatio)){
      width*=pixelRatio;height*=pixelRatio;
      viewport={width,height};
    }else fine=viewport.pen;
  }
  let samples=input.slice(from,to+1);
  const tolerance=fine ? .18 : .85;
  let filtered=false;
  if(!fine&&samples.length>2){
    const dx=(input[to][0]-x0)*width,dy=(input[to][1]-y0)*height;
    const straight=from===0&&to===input.length-1&&samples.every(([x,y])=>
      distanceFromChord2((x-x0)*width,(y-y0)*height,dx,dy,dx*dx+dy*dy)<=tolerance**2);
    if(!straight){
      samples=smoothGrid(input,viewport,from,to,first);
      // Simplify only after filtering. Fitting the raw grid first promotes
      // single-pixel steps to permanent right-angle Bezier controls.
      filtered=true;
    }
  }
  function fit(from, to) {
    const a = samples[from], b = samples[to];
    const dx = (b[0] - a[0]) * viewport.width, dy = (b[1] - a[1]) * viewport.height;
    const length2 = dx * dx + dy * dy;
    // Suppress residual grid ripples on long diagonals without replacing a
    // tight arc with a chord. The tolerance is in drawing pixels throughout.
    let worst = filtered ? Math.min(tolerance**2,Math.max(.055**2,length2/80**2)) : tolerance**2, split = -1;
    for (let i = from + 1; i < to; i++) {
      const x = (samples[i][0] - a[0]) * viewport.width, y = (samples[i][1] - a[1]) * viewport.height;
      const error = distanceFromChord2(x, y, dx, dy, length2);
      if (error > worst) { worst = error; split = i; }
    }
    if (split !== -1) {
      fit(from, split);
      fit(split, to);
      return;
    }
    // Keep a long fitted run from pulling an adjacent corner halfway down
    // its length when the midpoint spline rounds that corner.
    if (to >= from + 3 && length2 > 64) {
      const t = 4 / Math.sqrt(length2);
      for (const s of [t, 1 - t]) visit([interpolate(a[0], b[0], s), interpolate(a[1], b[1], s)]);
    }
    visit(b);
  }
  fit(0, samples.length - 1);
}

export function createPenPath(firstNormalized, size, viewport) {
  const {width, height} = size;
  if (!(Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0) ||
      (viewport && !(Number.isFinite(viewport.width)&&viewport.width>0&&Number.isFinite(viewport.height)&&viewport.height>0))) {
    throw new Error('无法确定笔迹所在页面的尺寸。');
  }

  const first = normalizedPoint(firstNormalized);
  const fixedKnots = [first];
  let committedPath = `M${svgPoint(first, size)}`;
  let previous;
  let last = first;
  let sampleCount = 1;
  const pending = [first];
  let from=0;
  let rawLast = first;

  function storeSegment(end, control) {
    committedPath += spanCommand(end, control, size);
  }
  function storeKnot(next) {
    if(fixedKnots.length>=MAX_POINTS)throw pointLimitError();
    joinKnots(previous, last, next, size, storeSegment);
    fixedKnots.push(next);
    previous = last;
    last = next;
  }
  function add(point) {
    const next = normalizedPoint(point);
    if (next[0] === rawLast[0] && next[1] === rawLast[1]) return false;
    if (sampleCount >= MAX_POINTS) throw pointLimitError();
    if (viewport) {
      if(pending.length>1&&isReversal(pending.at(-2),rawLast,next,width,height)){
        visitFittedKnots(pending,viewport,storeKnot,from,last);
        // Repeating the turning point makes the midpoint spline reach it
        // exactly, even if the neighboring filtered tangents differ.
        storeKnot(rawLast);
        pending.length = 0;
        pending.push(rawLast);
        from=0;
      }else if(pending.length>=SAMPLE_WINDOW){
        // A window boundary isn't a pen lift. Keep samples on both sides so
        // the last fitted knot does not snap back onto a raw mouse pixel.
        const end=pending.length-1-OVERLAP;
        visitFittedKnots(pending,viewport,storeKnot,from,last,end);
        pending.splice(0,end-OVERLAP);
        from=OVERLAP;
      }
      pending.push(next);
    } else {
      storeKnot(next);
    }
    rawLast = next;
    sampleCount++;
    return true;
  }

  function preview() {
    let path = committedPath;
    let before = previous, at = last;
    const emit = (end, control) => { path += spanCommand(end, control, size); };
    visitFittedKnots(pending, viewport, next => {
      joinKnots(before, at, next, size, emit);
      before = at;
      at = next;
    },from,last);
    return path + spanCommand(rawLast, null, size);
  }

  function finishStroke() {
    const bezierKnots = fixedKnots.slice();
    visitFittedKnots(pending, viewport, point => bezierKnots.push(point),from,last);
    if(bezierKnots.length>MAX_POINTS)throw pointLimitError();
    if (bezierKnots.length <= 2) return {points: bezierKnots.map(point => point.slice()), bezierKnots};

    const points = [first.slice()];
    let start = first;
    function flatten(end, control) {
      let steps = 1;
      if (control) {
        const dx = (end[0] - start[0]) * width, dy = (end[1] - start[1]) * height;
        const cx = (control[0] - start[0]) * width, cy = (control[1] - start[1]) * height;
        // A quadratic deviates by at most half its control point's distance
        // from the chord. Keep nearly straight spans as one vector segment.
        if (distanceFromChord2(cx, cy, dx, dy, dx * dx + dy * dy) > (2 * FLATNESS_POINTS) ** 2) {
          // At equal parameter values the maximum error is half the distance
          // to the chord midpoint. n equal intervals reduce that bound by n².
          const error = Math.hypot(cx - dx / 2, cy - dy / 2) / 2;
          steps = Math.max(1, Math.ceil(Math.sqrt(error / FLATNESS_POINTS)));
        }
      }
      if (points.length + steps + 1 > MAX_POINTS) throw pointLimitError();
      for (let step = 1; step < steps; step++) {
        const t = step / steps;
        points.push(start.map((value, axis) => interpolate(
          interpolate(value, control[axis], t), interpolate(control[axis], end[axis], t), t,
        )));
      }
      points.push(end.slice());
      start = end;
    }
    visitSpans(bezierKnots, size, flatten);
    points.push(rawLast.slice());
    return {points, bezierKnots};
  }

  return { add, preview, finishStroke, finish: () => finishStroke().points };
}
