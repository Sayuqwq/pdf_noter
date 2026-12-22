import {mergeTextFragments,selectionTextRect} from './text-fragments.js';
import {readingBounds} from './view-rotation.js';

// MuPDF reports Unicode characters. The Selection API addresses UTF-16
// positions. Keep a grapheme (including a surrogate pair) indivisible.
const stopCache=new WeakMap(),pageCache=new WeakMap();
let segmenter,wordSegmenter,measure;

// Keep each MuPDF text block together, in order of its first visible line.
// Spatial line sorting alone can interleave a vertical label or a second
// column in the middle of a paragraph. The word IDs remain unchanged.
export function textLayerOrder(words,legacy=false){
  const blocks=new Map();
  for(const [id,w] of words.entries()){
    const key=legacy?0:w.block;
    let lines=blocks.get(key);
    if(!lines){lines=new Map();blocks.set(key,lines);}
    const line=legacy?`${w.block}:${w.line}`:w.line;
    if(!lines.has(line))lines.set(line,[]);
    lines.get(line).push(id);
  }
  const order=[];
  for(const lines of blocks.values())for(const ids of lines.values()){
    ids.sort((a,b)=>words[a].word-words[b].word);
    for(const id of ids)order.push(id);
  }
  return order;
}

export function wordSeparator(previous,word){
  if(!previous)return '';
  if(previous.block===word.block&&previous.line===word.line&&previous.word+1===word.word&&
     Number.isInteger(word.spacesBefore)&&word.spacesBefore>=0&&word.spacesBefore<=64)
    return ' '.repeat(word.spacesBefore);
  return ' ';
}
function stops(word){
  const saved=stopCache.get(word);
  if(saved)return saved;
  const text=word.text,points=Array.from(text);
  let groups=null;
  if(/[^\x00-\x7f]/.test(text)&&globalThis.Intl?.Segmenter){
    segmenter??=new Intl.Segmenter(undefined,{granularity:'grapheme'});
    groups=new Set(Array.from(segmenter.segment(text),s=>s.index));
  }
  const edges=word.charEdges;
  const native=edges?.length===points.length-1&&edges.every((n,i)=>n>(edges[i-1]??0)&&n<1);
  const offsets=[0],positions=[0];
  let units=0,total=0;
  if(!native&&typeof document!=='undefined'&&!measure){
    measure=document.createElement('canvas').getContext('2d');
    measure.font='100px sans-serif';
  }
  for(let i=0;i<points.length;i++){
    if(i&&(!groups||groups.has(units))){
      offsets.push(units);
      positions.push(native?edges[i-1]:total);
    }
    units+=points[i].length;
    if(!native)total+=measure?.measureText(points[i]).width??1;
  }
  if(!native)for(let i=1;i<positions.length;i++)positions[i]=total?positions[i]/total:i/positions.length;
  offsets.push(text.length);positions.push(1);
  const result={positions,offsets};
  stopCache.set(word,result);
  return result;
}

function textAxis(word){
  const [x,y]=word.direction||[1,0];
  return Math.abs(x)>=Math.abs(y)?0:1;
}

export function offsetAt(word,along){
  const axis=textAxis(word),r=word.rect;
  const t=(along-r[axis])/r[axis+2];
  const f=word.direction?.[axis]<0?1-t:t;
  const {positions,offsets}=stops(word);
  let lo=0,hi=positions.length-1;
  while(lo<hi){
    const mid=(lo+hi)>>1;
    if(2*f<positions[mid]+positions[mid+1])hi=mid;else lo=mid+1;
  }
  return offsets[lo];
}

export function characterEdge(word,offset,end=false){
  const axis=textAxis(word),r=word.rect;
  let f=offset<=0?0:1;
  if(offset>0&&offset<word.text.length){
    const {positions,offsets}=stops(word);
    let lo=0,hi=offsets.length-1;
    while(lo<hi){
      const mid=(lo+hi)>>1;
      if(offsets[mid]<offset)lo=mid+1;else hi=mid;
    }
    f=positions[!end&&offsets[lo]!==offset?lo-1:lo];
  }
  return r[axis]+r[axis+2]*(word.direction?.[axis]<0?1-f:f);
}

export function wordFragment(word,from,to){
  const axis=textAxis(word),rect=[...word.rect];
  const startsWord=from===0,endsWord=to===word.text.length;
  if(!startsWord||!endsWord){
    const a=characterEdge(word,from),b=characterEdge(word,to,true);
    rect[axis]=Math.min(a,b);rect[axis+2]=Math.abs(a-b);
  }
  return {block:word.block,line:word.line,word:word.word,direction:word.direction,startsWord,endsWord,
    rect:selectionTextRect(rect,word,startsWord,endsWord)};
}

// Built only when a user selects text. Do not measure every text-layer DOM
// element on a mouse move. A replacement word array gets a new index.
function indexFor(page){
  const cached=pageCache.get(page.words);
  if(cached&&cached.first===page.text.firstChild)return cached;
  const entries=[],byNode=new Map(),lines=new Map();
  for(const span of page.text.children){
    const word=page.words[Number(span.dataset.wordIndex)],node=span.firstChild;
    if(!node||!word?.text)continue;
    const a=textAxis(word),c=1-a,r=word.rect,ink=word.markRect||r;
    const key=span.dataset.line;
    if(!lines.has(key))lines.set(key,{a,c,items:[],start:Infinity,end:-Infinity,low:Infinity,high:-Infinity,
      inkLow:Infinity,inkHigh:-Infinity});
    const line=lines.get(key);
    line.start=Math.min(line.start,r[a]);line.end=Math.max(line.end,r[a]+r[a+2]);
    line.low=Math.min(line.low,r[c]);line.high=Math.max(line.high,r[c]+r[c+2]);
    line.inkLow=Math.min(line.inkLow,ink[c]);line.inkHigh=Math.max(line.inkHigh,ink[c]+ink[c+2]);
    const entry={word,node,order:entries.length};
    entries.push(entry);byNode.set(node,entry);line.items.push(entry);
  }
  const result={first:page.text.firstChild,entries,byNode,lines};
  pageCache.set(page.words,result);
  return result;
}

// Double click needs the character under the pointer, even in the right
// half of a narrow period where the nearest caret is already past it.
function segmentAt(word,along,offset){
  const axis=textAxis(word),before=(along-characterEdge(word,offset))*(word.direction?.[axis]??1)<0;
  const character=Math.max(0,Math.min(word.text.length-1,offset-(before?1:0)));
  if(!globalThis.Intl?.Segmenter)return [0,word.text.length];
  wordSegmenter??=new Intl.Segmenter(undefined,{granularity:'word'});
  const info=stops(word);
  info.segments??=wordSegmenter.segment(word.text);
  const part=info.segments.containing(character);
  return [part.index,part.index+part.segment.length];
}

export function pageCaret(page,x,y,box=readingBounds(page.el),byWord=false){
  if(!page.textLoaded||!page.words?.length||!box.width||!box.height)return null;
  const {lines}=indexFor(page);
  const xy=[(x-box.left)/box.width,(y-box.top)/box.height],size=[page.geometry.width,page.geometry.height];
  let best=null,score=Infinity,distance=Infinity;
  for(const line of lines.values()){
    const {a,c,start,end,low,high,inkLow,inkHigh}=line;
    const along=Math.max(0,start-xy[a],xy[a]-end)*size[a];
    const cross=Math.max(0,inkLow-xy[c],xy[c]-inkHigh)*size[c];
    const center=Math.abs(xy[c]-(inkLow+inkHigh)/2)*size[c];
    // Crossing the last glyph must stay on that line. A neighbor can win
    // when the pointer actually moves vertically or enters its own column.
    const cost=center+cross*4+Math.min(along*.35,(high-low)*size[c]*.2);
    if(cost<score||(cost===score&&along<distance)){score=cost;distance=along;best=line;}
  }
  if(!best)return null;
  const a=best.a,position=xy[a];
  let part,nearest=Infinity;
  for(const item of best.items){
    const r=item.word.rect;
    const gap=Math.max(0,r[a]-position,position-r[a]-r[a+2]);
    if(gap<nearest){part=item;nearest=gap;}
  }
  const caret={node:part.node,offset:offsetAt(part.word,position)};
  if(byWord&&nearest===0&&xy[best.c]>=best.low&&xy[best.c]<=best.high)
    caret.segment=segmentAt(part.word,position,caret.offset);
  return caret;
}

export function canonicalEnds(page,anchor,focus,otherPage=page){
  const source=indexFor(page),target=otherPage===page?source:indexFor(otherPage);
  const a=source.byNode.get(anchor.node),f=target.byNode.get(focus.node);
  if(!a||!f||a===f)return [anchor,focus];
  const reverse=source===target?a.order>f.order:page.index>otherPage.index;
  let [left,right]=reverse?[focus,anchor]:[anchor,focus];
  const first=reverse?f:a,last=reverse?a:f;
  const start=(reverse?target:source).entries,end=(reverse?source:target).entries;
  const adjacent=Math.abs(page.index-otherPage.index)===1;
  // A separator is selected only when there is text on both sides of it.
  if(left.offset===first.node.length){
    const next=start[first.order+1]??(adjacent&&end[0]);
    if(next)left={node:next.node,offset:0};
  }
  if(right.offset===0){
    const prev=end[last.order-1]??(adjacent&&start.at(-1));
    if(prev)right={node:prev.node,offset:prev.node.length};
  }
  if(left.node.compareDocumentPosition(right.node)&Node.DOCUMENT_POSITION_PRECEDING)return [anchor,anchor];
  return reverse?[right,left]:[left,right];
}

export function selectionRects(page,range){
  if(!page?.textLoaded||!page.words?.length||range.collapsed)return [];
  const {entries,byNode}=indexFor(page);
  const first=byNode.get(range.startContainer),last=byNode.get(range.endContainer);
  const parts=[];
  for(let i=first?.order??0;i<=(last?.order??entries.length-1);i++){
    const e=entries[i];
    if((!first||!last)&&!range.intersectsNode(e.node))continue;
    const from=e===first?range.startOffset:0,to=e===last?range.endOffset:e.word.text.length;
    if(to<=from)continue;
    const part=wordFragment(e.word,from,to);
    if(part.rect[2]>0&&part.rect[3]>0)parts.push(part);
  }
  return mergeTextFragments(parts,[page.geometry.width,page.geometry.height]);
}
