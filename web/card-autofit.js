const READY_CHART = '.leafnote-flowchart[data-flowchart-state="ready"]';
const MEDIA = `img,.table-scroll,${READY_CHART}`;
const OMIT_TEXT = `[hidden],.table-scroll,${READY_CHART}`;
const EPSILON = .05;
const WIDTH_STEPS_PER_PIXEL = 4;
// Apply once to the measured size, in the object's unscaled layout pixels.
export const FIT_ALLOWANCE = 1;
const MAX_TEXT_RECTS = 10000;
const LAYOUT_ERROR = '无法可靠测量批注卡片内容，请稍后重试。';

function boxSize(element) {
  const style = getComputedStyle(element);
  let width = parseFloat(style.width), height = parseFloat(style.height);
  if (style.boxSizing !== 'border-box') {
    width += boxEdges(style, 'Left', 'Right');
    height += boxEdges(style, 'Top', 'Bottom');
  }
  return {width, height};
}

function boxEdges(style, start, end) {
  return parseFloat(style[`padding${start}`]) + parseFloat(style[`padding${end}`])
    + parseFloat(style[`border${start}Width`]) + parseFloat(style[`border${end}Width`]);
}

function layoutFrame(card) {
  const {width, height} = boxSize(card);
  const rect = card.getBoundingClientRect();
  if (!(width > 0 && height > 0 && rect.width > 0 && rect.height > 0)) throw new Error(LAYOUT_ERROR);
  // A reading card and its canvas may each apply their own scale.
  return {width, height, xScale: rect.width / width, yScale: rect.height / height};
}

function textNodes(body) {
  const nodes = [], walker = body.ownerDocument.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.length && !node.parentElement.closest(OMIT_TEXT)) nodes.push(node);
  }
  return nodes;
}

function textRects(node, range, top, frame) {
  range.selectNodeContents(node);
  return Array.from(range.getClientRects(), rect => [
    (rect.top - top) / frame.yScale, rect.width / frame.xScale, rect.height / frame.yScale,
  ]);
}

function sameNumbers(a, b) {
  return a.length === b.length && a.every((value, index) => Math.abs(value - b[index]) <= EPSILON);
}

function mediaSize(element, frame) {
  const rect = element.getBoundingClientRect();
  const width = rect.width / frame.xScale, height = rect.height / frame.yScale;
  if (!element.matches(READY_CHART)) return [width, height];
  const diagram = element.querySelector('svg')?.getBoundingClientRect();
  if (!diagram?.width || !diagram.height) throw new Error(LAYOUT_ERROR);
  const diagramWidth = diagram.width / frame.xScale;
  const available = width - boxEdges(getComputedStyle(element), 'Left', 'Right');
  // A large diagram can intentionally extend beyond its own viewport.
  return [Math.min(available, diagramWidth), diagramWidth, diagram.height / frame.yScale, height];
}

function prepareMedia(source, clone, frame) {
  return Array.from(source.querySelectorAll(MEDIA), (element, index) => {
    const copy = clone[index];
    if (element.matches('img') && element.getClientRects().length) {
      if (!element.complete || !element.naturalWidth) throw new Error('批注图片尚未加载，请稍后重试。');
      const {width, height} = boxSize(element);
      // Preserve the decoded image box without starting a second request.
      copy.removeAttribute('src');
      copy.removeAttribute('srcset');
      Object.assign(copy.style, {boxSizing: 'border-box', width: `${width}px`, height: `${height}px`});
    }
    return mediaSize(element, frame);
  });
}

/** Measure a reading card in untransformed CSS pixels without changing its DOM. */
export function measureCardFit(card, {horizontal, vertical, minWidth, maxWidth, minHeight}) {
  const frame = layoutFrame(card);
  const scroll = card.querySelector('.card-scroll'), body = scroll?.querySelector('.card-body');
  const document = card.ownerDocument;
  if (!body || !card.parentElement) throw new Error(LAYOUT_ERROR);
  if (document.fonts?.status === 'loading' || scroll.querySelector('[data-flowchart-state="loading"]')) {
    throw new Error('批注内容尚未加载，请稍后重试。');
  }

  const clone = card.cloneNode(true), cloneScroll = clone.querySelector('.card-scroll');
  const cloneBody = cloneScroll.querySelector('.card-body'), cloneMedia = cloneScroll.querySelectorAll(MEDIA);
  const media = prepareMedia(scroll, cloneMedia, frame);
  const range = document.createRange();
  const top = body.getBoundingClientRect().top;
  const original = horizontal ? textNodes(body) : [];
  const candidateNodes = horizontal ? textNodes(cloneBody) : [];
  let totalRects = 0;
  const lines = original.map(node => {
    const rects = textRects(node, range, top, frame);
    totalRects += Math.max(1, rects.length);
    if (totalRects > MAX_TEXT_RECTS) throw new Error('批注内容过长，无法自动调整宽度。');
    return rects;
  });
  const horizontalOverflow = Math.max(1, scroll.scrollWidth - scroll.clientWidth);

  // Keep the same ancestor styles. Paint containment keeps the temporary
  // layout out of the workspace's scrollable bounds, even at overview zoom.
  const host = document.createElement('div');
  host.inert = true;
  host.setAttribute('aria-hidden', 'true');
  host.style.cssText = 'position:absolute;left:0;top:0;width:0;height:0;overflow:hidden;contain:strict;visibility:hidden;pointer-events:none';
  Object.assign(clone.style, {
    boxSizing: 'border-box', position: 'absolute', inset: '0 auto auto 0',
    height: 'auto', maxWidth: 'none', maxHeight: 'none', transform: 'none',
  });
  host.append(clone);
  card.parentElement.append(host);
  try {
    function layout(width) {
      clone.style.width = `${width}px`;
      return layoutFrame(clone);
    }

    function preservesLayout(width) {
      const probe = layout(width);
      if (cloneScroll.scrollWidth - cloneScroll.clientWidth > horizontalOverflow) return false;
      if (!media.every((sizes, index) => sameNumbers(sizes, mediaSize(cloneMedia[index], probe)))) return false;
      const cloneTop = cloneBody.getBoundingClientRect().top;
      // A range for each text node retains its fragments on every visual line,
      // including wrapped rich text with different inline fonts or styles.
      return lines.every((rects, index) => {
        const candidate = textRects(candidateNodes[index], range, cloneTop, probe);
        return rects.length === candidate.length && rects.every((rect, part) => sameNumbers(rect, candidate[part]));
      });
    }

    let width = frame.width;
    if (!preservesLayout(width)) throw new Error(LAYOUT_ERROR);
    if (horizontal) {
      width = Math.min(width, maxWidth);
      if (width !== frame.width && !preservesLayout(width)) throw new Error('当前位置的可用宽度无法保留原有换行。');
      let low = Math.ceil(Math.min(width, minWidth) * WIDTH_STEPS_PER_PIXEL);
      let high = Math.floor(width * WIDTH_STEPS_PER_PIXEL);
      while (low <= high) {
        const middle = Math.floor((low + high) / 2);
        const candidate = middle / WIDTH_STEPS_PER_PIXEL;
        if (preservesLayout(candidate)) {
          width = candidate;
          high = middle - 1;
        } else {
          low = middle + 1;
        }
      }
      const padded = Math.min(maxWidth, width + FIT_ALLOWANCE);
      // A fully stretched table or a line at its wrap boundary may have no
      // room for the allowance. Preserve that layout on subsequent fits too.
      if (preservesLayout(padded)) width = padded;
      else if (frame.width < padded) width = frame.width;
    }
    const height = vertical ? Math.max(minHeight, Math.ceil(layout(width).height)) + FIT_ALLOWANCE : frame.height;
    return {width, height};
  } finally {
    host.remove();
  }
}
