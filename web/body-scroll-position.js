// Identify a visible character independently of the reading and editing DOMs.
// Tables and diagrams occupy one position even when editing shows their source.
function contentRuns(scroll) {
  const runs = [], text = [], blocks = [];
  let length = 0, lastBlock;
  function add(node, value, block) {
    if (block !== lastBlock) { blocks.push(length); lastBlock = block; }
    runs.push({node, start: length, length: value.length});
    text.push(value);
    length += value.length;
  }
  function visit(node, block) {
    if (node.nodeType === Node.TEXT_NODE) {
      if (node.length) add(node, node.data, block);
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    if (node.matches('pre[data-leafnote-flowchart="true"]')) {
      const preview = node.nextElementSibling;
      add(node.hidden && preview?.matches('.leafnote-flowchart') ? preview : node, '\uFFFC', node);
    } else if (node.matches('[hidden],.leafnote-flowchart,[data-leafnote-md-token],[data-leafnote-md-heading-token],[data-leafnote-md-kind="comment"]')) {
      return;
    } else if (node.matches('table,img,hr,br')) {
      const br = node.matches('br');
      add(node, br ? '\n' : '\uFFFC', br ? block : node);
    } else {
      const parent = node.matches('p,div,li,h1,h2,h3,h4,h5,h6,blockquote,pre') ? node : block;
      for (const child of node.childNodes) visit(child, parent);
    }
  }
  visit(scroll, scroll);
  return {runs, blocks, text: text.join('')};
}

function firstMatch(length, predicate) {
  let lo = 0, hi = length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (predicate(mid)) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

function characterRect(range, run, offset) {
  if (run.node.nodeType !== Node.TEXT_NODE) return run.node.getBoundingClientRect();
  range.setStart(run.node, offset);
  range.setEnd(run.node, offset + 1);
  return range.getBoundingClientRect();
}

function viewportScale(scroll, rect) {
  return rect.height / parseFloat(getComputedStyle(scroll).height) || 1;
}

export function captureBodyScroll(scroll) {
  if (!scroll || scroll.scrollTop <= 0) return {top: 0};
  const top = scroll.scrollTop, view = scroll.getBoundingClientRect();
  if (!view.height) return {top};
  const {runs, blocks, text} = contentRuns(scroll), range = document.createRange();
  const index = firstMatch(runs.length, i => characterRect(range, runs[i], runs[i].length - 1).bottom > view.top);
  if (index === runs.length) return {top};
  const run = runs[index];
  const at = firstMatch(run.length, i => characterRect(range, run, i).bottom > view.top);
  const rect = characterRect(range, run, at), offset = run.start + at;
  const block = firstMatch(blocks.length, i => blocks[i] > offset) - 1;
  const insideBlock = run.node.nodeType === Node.ELEMENT_NODE && rect.top < view.top && rect.height > 0;
  return {
    top, offset, block, before: text.slice(Math.max(0, offset - 24), offset), after: text.slice(offset, offset + 24),
    next: block + 1 < blocks.length ? text.slice(blocks[block+1], Math.min(blocks[block+2] ?? text.length, blocks[block+1]+24)) : '',
    previous: block > 0 ? text.slice(Math.max(blocks[block-1], blocks[block]-24), blocks[block]) : '',
    inset: insideBlock ? 0 : (rect.top - view.top) / viewportScale(scroll, view),
    fraction: insideBlock ? (view.top - rect.top) / rect.height : 0,
  };
}

// Most notes map directly by character offset. Legacy source/render pairs can
// differ; prefer the closest occurrence of the captured text in that case.
function matchingOffset(text, blocks, {offset, before, after, next, previous, block}) {
  for (const [quote, prefix] of [[before + after, before.length], [after, 0], [before, before.length]]) {
    if (!quote) continue;
    const expected = Math.max(0, offset - prefix);
    if (text.startsWith(quote, expected)) return expected + prefix;
    const left = text.lastIndexOf(quote, expected), right = text.indexOf(quote, expected);
    if (left >= 0 && (right < 0 || expected - left <= right - expected)) return left + prefix;
    if (right >= 0) return right + prefix;
  }
  // If the whole paragraph disappeared, align to a surviving *block boundary*.
  // The neighbor's opening words may also occur in its middle.
  for (const [quote, atEnd] of [[next, false], [previous, true]]) {
    if (!quote) continue;
    let best = -1;
    for (let i = 0; i < blocks.length; i++) {
      const end = blocks[i + 1] ?? text.length;
      const matches = atEnd ? text.endsWith(quote, end) : text.startsWith(quote, blocks[i]);
      if (matches && (best < 0 || Math.abs(i - block) < Math.abs(best - block))) best = i;
    }
    if (best >= 0) return atEnd ? (blocks[best + 1] ?? text.length) - 1 : blocks[best];
  }
  return blocks[Math.min(block, blocks.length - 1)] ?? offset;
}

export function restoreBodyScroll(scroll, anchor) {
  if (!scroll || !anchor) return;
  const view = scroll.getBoundingClientRect();
  if (anchor.offset === undefined || !view.height || scroll.scrollHeight <= scroll.clientHeight) {
    scroll.scrollTop = anchor.top;
    return;
  }
  const {runs, blocks, text} = contentRuns(scroll);
  if (!runs.length) { scroll.scrollTop = anchor.top; return; }
  const offset = Math.min(text.length - 1, matchingOffset(text, blocks, anchor));
  const run = runs[firstMatch(runs.length, i => runs[i].start + runs[i].length > offset)];
  const rect = characterRect(document.createRange(), run, offset - run.start);
  scroll.scrollTop += (rect.top + anchor.fraction * rect.height - view.top) / viewportScale(scroll, view) - anchor.inset;
}
