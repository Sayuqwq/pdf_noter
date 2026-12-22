import {readingBounds} from './view-rotation.js';
import {characterEdge,textLayerOrder,wordSeparator} from './pdf-text-geometry.js';
// LeafNote anchor.js index/rangeAt/compact adapted to the PDF word layer.
// Text establishes character boundaries; PDF rectangles only disambiguate
// repeated passages. Intersecting font boxes must not expand a text range.
const MAX_TEXT=1000000,MAX_MATCHES=1000;
function textIndex(entries) {
  const nodes=[],byNode=new Map(),parts=[];
  let offset=0;
  for(const entry of entries){
    const gap=wordSeparator(nodes.at(-1)?.word,entry.word);
    if(gap){parts.push(gap);offset+=gap.length;}
    const part={...entry,order:nodes.length,start:offset,end:offset+entry.node.length};
    nodes.push(part);byNode.set(part.node,part);parts.push(part.node.data);offset=part.end;
  }
  return {text:parts.join(''),nodes,byNode};
}

// Keep both native order and the pre-1.1.22 spatial order available to
// locate quotations already saved with a margin label between two lines.
export function* pageTextIndexes(page) {
  const entries=[];let length=0;
  for(const span of page.text.querySelectorAll('span[data-word-index]')) {
    const id=Number(span.dataset.wordIndex),node=span.firstChild,word=page.words[id];
    if(!node||node.nodeType!==Node.TEXT_NODE||!node.length||!word)continue;
    length+=node.length;if(length>MAX_TEXT)return;
    entries.push({id,node,word});
  }
  yield textIndex(entries);
  if(entries.every(({word:w})=>Number.isInteger(w.block)&&Number.isInteger(w.line)&&Number.isInteger(w.word))){
    const native=entries.slice().sort(({word:a},{word:b})=>a.block-b.block||a.line-b.line||a.word-b.word);
    if(native.some((entry,i)=>entry!==entries[i]))yield textIndex(native);
    if(entries.some(({id},i)=>id!==i)){
      const byId=new Map(entries.map(e=>[e.id,e]));
      const legacy=textLayerOrder(page.words,true).map(id=>byId.get(id)).filter(Boolean);
      if(legacy.some((e,i)=>e!==entries[i])&&legacy.some((e,i)=>e!==native[i]))yield textIndex(legacy);
    }
  }
}
export function partAt(index,offset,end=false) {
  let low=0,high=index.nodes.length;
  while(low<high){const mid=(low+high)>>1;if(end?index.nodes[mid].end>=offset:index.nodes[mid].end>offset)high=mid;else low=mid+1;}
  return index.nodes[low];
}
function compact(text) {
  let result='',map=[];for(let i=0;i<text.length;i++)if(!/\s/.test(text[i])){result+=text[i];map.push(i);}
  return {text:result,map};
}
function occurrences(text,needle,map) {
  const found=[];let pos=text.indexOf(needle);
  while(pos>=0){
    if(found.length===MAX_MATCHES)return null;
    found.push({start:map?map[pos]:pos,end:map?map[pos+needle.length-1]+1:pos+needle.length});
    pos=text.indexOf(needle,pos+1);
  }
  return found;
}
function intervalCost(a,b,axis){return Math.abs(a[axis]-b[axis])+Math.abs(a[axis]+a[axis+2]-b[axis]-b[axis+2]);}
function endpointCost(part,offset,side,target,size,precise) {
  const {word}=part,w=word.rect,n=word.markRect||w,d=word.direction||[1,0];
  const axis=Math.abs(d[0])>=Math.abs(d[1])?0:1,cross=1-axis,forward=d[axis]>=0;
  offset=Math.max(0,Math.min(word.text.length,offset));
  let along=w[axis]+w[axis+2]*(forward?offset/word.text.length:1-offset/word.text.length);
  if(precise&&offset>0&&offset<word.text.length){
    along=characterEdge(word,offset,side==='end');
  }
  const edge=target[axis]+((side==='start')===forward?0:target[axis+2]);
  // Either native ink bounds or old font bounds can be present in saved files.
  const across=Math.min(intervalCost(n,target,cross),intervalCost(w,target,cross));
  return Math.abs(along-edge)*size[axis]+across*size[cross];
}
export function rangeFromQuote(page,note) {
  const needle=String(note.quote||'').trim();if(!needle||needle.length>100000||!note.rects?.length)return null;
  const candidates=[],seen=new Set();
  for(const index of pageTextIndexes(page)){
    let matches=occurrences(index.text,needle);
    if(matches&&!matches.length){
      const source=compact(index.text),query=compact(needle).text;
      matches=occurrences(source.text,query,source.map);
    }
    if(!matches)return null;
    for(const {start,end} of matches){
      const a=partAt(index,start),b=partAt(index,end,true);
      const key=[a.id,start-a.start,b.id,end-b.start].join(':');
      if(!seen.has(key)){seen.add(key);candidates.push({index,start,end,a,b});}
    }
  }
  if(!candidates.length)return null;
  const box=readingBounds(page.el),size=[page.geometry.width,page.geometry.height];
  if(!box.width||!box.height)return null;
  const cost=(c,precise)=>endpointCost(c.a,c.start-c.a.start,'start',note.rects[0],size,precise)+endpointCost(c.b,c.end-c.b.start,'end',note.rects.at(-1),size,precise);
  // Native bounds rank candidates without browser layout. Measure only nearby
  // alternatives, keeping repeated-text documents bounded during selection.
  for(const c of candidates)c.score=cost(c,false);
  candidates.sort((a,b)=>a.score-b.score);
  const nearby=candidates.filter(c=>c.score<=candidates[0].score+2*Math.max(
    candidates[0].a.word.fontSize||20,candidates[0].b.word.fontSize||20));
  if(nearby.length>32)return null;
  for(const c of nearby)c.score=cost(c,true);
  nearby.sort((a,b)=>a.score-b.score);
  if(nearby[1]&&Math.abs(nearby[1].score-nearby[0].score)<.01)return null;
  const {index,start,end}=nearby[0];
  return {index,start,end};
}

// Legacy highlights without a quote still need a unique native line per rect.
// Never union words from every line whose font boxes merely touch the mark.
export function wordsForRect(rect,words) {
  const groups=new Map();
  for(let index=0;index<words.length;index++){
    const word=words[index],w=word.rect,n=word.markRect||w,d=word.direction||[1,0],axis=Math.abs(d[0])>=Math.abs(d[1])?0:1,cross=1-axis;
    if(Math.min(rect[axis]+rect[axis+2],w[axis]+w[axis+2])<=Math.max(rect[axis],w[axis]))continue;
    if(Math.max(Math.min(rect[cross]+rect[cross+2],w[cross]+w[cross+2])-Math.max(rect[cross],w[cross]),Math.min(rect[cross]+rect[cross+2],n[cross]+n[cross+2])-Math.max(rect[cross],n[cross]))<=0)continue;
    const key=`${word.block}:${word.line}:${d.join(',')}`;
    let group=groups.get(key);if(!group){group={indices:[],cross,low:Infinity,high:-Infinity,inkLow:Infinity,inkHigh:-Infinity};groups.set(key,group);}
    group.indices.push(index);group.low=Math.min(group.low,w[cross]);group.high=Math.max(group.high,w[cross]+w[cross+2]);group.inkLow=Math.min(group.inkLow,n[cross]);group.inkHigh=Math.max(group.inkHigh,n[cross]+n[cross+2]);
  }
  const matches=[...groups.values()];
  for(const g of matches){const low=rect[g.cross],high=low+rect[g.cross+2],iou=(a,b)=>Math.max(0,Math.min(b,high)-Math.max(a,low))/Math.max(b-a,high-low,Math.max(b,high)-Math.min(a,low));g.score=Math.max(iou(g.low,g.high),iou(g.inkLow,g.inkHigh));}
  matches.sort((a,b)=>b.score-a.score);
  if(!matches[0]||matches[0].score<.4||matches[1]&&Math.abs(matches[0].score-matches[1].score)<.01)return [];
  return matches[0].indices;
}
