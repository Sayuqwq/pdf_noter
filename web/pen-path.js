const FLATNESS_POINTS = 0.1;
const MAX_POINTS = 100_000;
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
  return (ax / a) * (bx / b) + (ay / a) * (by / b) <= -0.98;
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

export function createPenPath(firstNormalized, { width, height }) {
  if (!(Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0)) {
    throw new Error('无法确定笔迹所在页面的尺寸。');
  }

  const first = normalizedPoint(firstNormalized);
  const segments = [];
  const svgPoint = ([x, y]) => `${x * width},${y * height}`;
  let committedPath = `M${svgPoint(first)}`;
  let previous;
  let last = first;
  let sampleCount = 1;

  function appendSegment(end, control) {
    segments.push({ end, control });
    committedPath += control ? ` Q${svgPoint(control)} ${svgPoint(end)}` : ` L${svgPoint(end)}`;
  }

  function add(point) {
    const next = normalizedPoint(point);
    if (next[0] === last[0] && next[1] === last[1]) return false;
    if (sampleCount >= MAX_POINTS) throw pointLimitError();

    const end = midpoint(last, next);
    // Neighboring quadratics share a tangent at their midpoint join. A near
    // reversal keeps its turning point so it still reaches the sampled extent.
    if (!previous || isReversal(previous, last, next, width, height)) {
      if (previous) appendSegment(last);
      appendSegment(end);
    } else {
      appendSegment(end, last);
    }
    previous = last;
    last = next;
    sampleCount++;
    return true;
  }

  function preview() {
    return `${committedPath} L${svgPoint(last)}`;
  }

  function finish() {
    if (sampleCount === 1) return [first.slice()];
    if (sampleCount === 2) return [first.slice(), last.slice()];

    const points = [first.slice()];
    let start = first;
    for (const { end, control } of segments) {
      let steps = 1;
      if (control) {
        const [middleX, middleY] = midpoint(start, end);
        // The maximum distance to the chord at matching parameter values is
        // half the control point's distance to the chord midpoint. Dividing
        // the parameter interval into n parts reduces that bound by n².
        const error = Math.hypot((control[0] - middleX) * width, (control[1] - middleY) * height) / 2;
        steps = Math.max(1, Math.ceil(Math.sqrt(error / FLATNESS_POINTS)));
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
    points.push(last.slice());
    return points;
  }

  return { add, preview, finish };
}
