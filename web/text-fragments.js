// Merge only consecutive words in the same text line whose adjoining ends are selected.
export function mergeTextFragments(fragments, size = [1, 1]) {
  return mergeFragments(fragments, size).map(item => item.rect);
}

function mergeFragments(fragments, size) {
  const result = [];
  for (const item of fragments) {
    const previous = result[result.length - 1];
    const direction = item.direction || [1, 0];
    const axis = Math.abs(direction[0]) >= Math.abs(direction[1]) ? 0 : 1, cross = 1-axis;
    const a = previous?.lastRect, b = item.rect;
    const gap = a ? (direction[axis] >= 0 ? b[axis]-(a[axis]+a[axis+2]) : a[axis]-(b[axis]+b[axis+2])) : Infinity;
    const overlap = a ? Math.min(a[cross]+a[cross+2],b[cross]+b[cross+2])-Math.max(a[cross],b[cross]) : 0;
    if (previous && previous.block === item.block && previous.line === item.line &&
        previous.word + 1 === item.word && previous.endsWord && item.startsWord && overlap > 0 &&
        gap*size[axis] <= 4*Math.max(a[cross+2], b[cross+2])*size[cross]) {
      const union = previous.rect;
      const left = Math.min(union[0], b[0]), top = Math.min(union[1], b[1]);
      previous.rect = [left, top, Math.max(union[0]+union[2], b[0]+b[2])-left, Math.max(union[1]+union[3], b[1]+b[3])-top];
      previous.word = item.endWord ?? item.word; previous.endsWord = item.endsWord; previous.lastRect = b;
    } else result.push({...item, word:item.endWord ?? item.word, rect: [...item.rect], lastRect: item.rect});
  }
  return result;
}

// Range rectangles supply partial-word positions along a line only. Their
// height comes from the browser's substitute font and is not PDF geometry.
export function selectionTextRect(rect, word, startsWord = false, endsWord = false) {
  const result = [...rect], direction = word.direction || [1, 0];
  const axis = Math.abs(direction[0]) >= Math.abs(direction[1]) ? 0 : 1, cross = 1-axis;
  const native = word.markRect || word.rect, r = word.rect;
  result[cross] = Math.max(0,native[cross]); result[cross+2] = Math.max(0,Math.min(1,native[cross]+native[cross+2])-result[cross]);
  let low = Math.max(r[axis], result[axis]), high = Math.min(r[axis]+r[axis+2], result[axis]+result[axis+2]);
  if (direction[axis] >= 0 ? startsWord : endsWord) low = r[axis];
  if (direction[axis] >= 0 ? endsWord : startsWord) high = r[axis]+r[axis+2];
  low=Math.max(0,low);high=Math.min(1,high);
  result[axis] = low; result[axis+2] = Math.max(0, high-low);
  return result;
}

function nativeFragment(rect, words, size) {
  const groups = new Map();
  for (const word of words) {
    const r = word.rect, direction = word.direction || [1, 0];
    const axis = Math.abs(direction[0]) >= Math.abs(direction[1]) ? 0 : 1, cross = 1-axis;
    const along = Math.min(rect[axis]+rect[axis+2],r[axis]+r[axis+2])-Math.max(rect[axis],r[axis]);
    const across = Math.min(rect[cross]+rect[cross+2],r[cross]+r[cross+2])-Math.max(rect[cross],r[cross]);
    if (along <= 0 || across < .5*Math.min(rect[cross+2],r[cross+2])) continue;
    const key = `${word.block}:${word.line}:${direction.join(',')}`;
    let group = groups.get(key);
    if (!group) { group={axis,cross,words:[],score:0,coverage:0}; groups.set(key,group); }
    group.words.push(word); group.score += along*across; group.coverage += along;
  }
  const sorted = [...groups.values()].sort((a,b)=>b.score-a.score), best = sorted[0];
  const fallback = {rect:[...rect], direction:[1,0]};
  if (!best || sorted[1]?.score >= best.score*.65) return fallback;
  const {axis,cross} = best;
  const ordered = best.words.sort((a,b)=>a.word-b.word), first=ordered[0], last=ordered.at(-1);
  const alongLow=Math.min(first.rect[axis],last.rect[axis]);
  const alongHigh=Math.max(first.rect[axis]+first.rect[axis+2],last.rect[axis]+last.rect[axis+2]);
  // MuPDF can include a trailing space in the search box while the word box
  // stops at the last glyph. Bound that overhang in page points, not as a
  // fraction of the word width (particularly unreliable for short words).
  const em = word => word.fontSize || word.rect[cross+2]*size[cross];
  const forward=(first.direction||[1,0])[axis]>=0;
  const lowTolerance=em(forward?first:last)/size[axis];
  const highTolerance=em(forward?last:first)/size[axis];
  const low=rect[axis],high=low+rect[axis+2];
  if(low < alongLow-lowTolerance || high > alongHigh+highTolerance)return fallback;
  let top=Infinity,bottom=-Infinity,nativeTop=1,nativeBottom=0;
  for(const word of ordered){const r=word.rect,n=word.markRect||r;top=Math.min(top,r[cross]);bottom=Math.max(bottom,r[cross]+r[cross+2]);nativeTop=Math.min(nativeTop,n[cross]);nativeBottom=Math.max(nativeBottom,n[cross]+n[cross+2]);}
  // Leave unknown/manual geometry intact instead of pulling it to nearby text.
  const textWidth=Math.min(high,alongHigh)-Math.max(low,alongLow);
  if (best.coverage < textWidth*.5 || rect[cross+2] > (bottom-top)*1.8 || rect[cross+2] < (bottom-top)*.4) return fallback;
  nativeTop=Math.max(0,nativeTop);nativeBottom=Math.min(1,nativeBottom);
  if(nativeBottom<=nativeTop)return fallback;
  const aligned = [...rect]; aligned[cross]=nativeTop; aligned[cross+2]=nativeBottom-nativeTop;
  const coversLow=low<=alongLow+1e-7, coversHigh=high>=alongHigh-1e-7;
  return {...first,rect:aligned,endWord:last.word,direction:first.direction||[1,0],
    startsWord:forward?coversLow:coversHigh, endsWord:forward?coversHigh:coversLow};
}

export function highlightTextGeometry(rects, words, size = [1, 1]) {
  // Display-only normalization also fixes old browser-height rectangles. It
  // never changes the saved annotation or its partial-word horizontal edges.
  const fragments=rects.map(rect=>nativeFragment(rect,words,size));
  return mergeFragments(fragments,size).map(({rect,direction,baseline,fontSize})=>({rect,direction,baseline,fontSize}));
}

export function mergeExistingHighlight(rects, words, size = [1, 1]) {
  return highlightTextGeometry(rects,words,size).map(item=>item.rect);
}
