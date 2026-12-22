import {source,decorate,inlineSource,render as renderMarkdown,validate,codeLiteral,escapeText} from './note-editor/markdown.js';
import {html,text as contentText} from './note-editor/document.js';
import {createTextMatcher,objectMatches,searchCandidates} from './search-objects.js';
import {createSearchProjection,searchBlocks} from './search-object-text.js';

const token='[data-leafnote-md-token],[data-leafnote-md-heading-token]';
const group='[data-leafnote-md-kind]';
const code='[data-leafnote-md-kind="code"]';

// Hidden comments may start and end in different inline styles. Keep all their
// original nodes in place and omit just those intervals from the writable text.
function commentSpans(box){
  const walker=box.ownerDocument.createTreeWalker(box,4),hidden=new Map(),nodes=[];
  let start=null;
  while(walker.nextNode()){
    const node=walker.currentNode,parent=node.parentElement;
    nodes.push(node);
    if(parent.closest('pre,code,'+code+',[data-leafnote-md-kind="escape"]'))continue;
    if(parent.closest(token)&&!parent.parentElement.matches('[data-leafnote-md-kind="comment"]'))continue;
    for(const marker of node.data.matchAll(/(\\*)%%/g)){
      if(marker[1].length%2)continue;
      const offset=marker.index+marker[1].length,index=nodes.length-1;
      if(start===null){start={index,offset};continue;}
      for(let i=start.index;i<=index;i++){
        const target=nodes[i],spans=hidden.get(target)||[];
        spans.push([i===start.index?start.offset:0,i===index?offset+2:target.length]);
        hidden.set(target,spans);
      }
      start=null;
    }
  }
  return hidden;
}

function writableText(box,rich){
  const projection=createSearchProjection(true),hidden=rich?commentSpans(box):new Map();
  let block=0;
  function append(node,lo,hi){
    let offset=lo;
    if(rich){
      for(const newline of node.data.slice(lo,hi).matchAll(/[\r\n]+/g)){
        const start=lo+newline.index;
        projection.append(node,offset,start,block);
        offset=start+newline[0].length;
        projection.append(node,start,offset,++block);
        block++;
      }
    }
    projection.append(node,offset,hi,block);
  }
  function visit(node){
    if(node.nodeType===3){
      let lo=0,end=node.length;
      if(rich&&node.parentElement.matches(code)&&/^ [\s\S]* $/.test(node.data)&&node.data.trim()){lo++;end--;}
      for(const [from,to] of hidden.get(node)||[]){if(from>lo)append(node,lo,from);lo=Math.max(lo,to);}
      if(end>lo)append(node,lo,end);
      return;
    }
    if(node.nodeType!==1||node.hidden||node.matches(token))return;
    if(node.matches('style,script,svg,iframe,canvas,.leafnote-flowchart,pre[data-leafnote-flowchart="true"]')){
      block++;return;
    }
    const structural=searchBlocks.has(node.localName);
    if(structural){block++;projection.breakBlock();}
    for(const child of node.childNodes)visit(child);
    if(structural){block++;projection.breakBlock();}
  }
  visit(box);
  return projection;
}

function rewrite(candidate,hits,replacement){
  const {note,part}=candidate,rich=part==='card',box=document.createElement('div');
  if(rich)decorate(source(box,note));else box.textContent=note.description||'';
  const {text:value,runs}=writableText(box,rich),edits=new Map(),changedCodes=new Map(),escapes=new Set();
  if(hits[0].fieldText!==value)return {count:0,skipped:hits.length};
  let index=0,count=0,skipped=0,escapedReplacement;
  for(const hit of hits){
    while(index<runs.length&&runs[index].end<=hit.start)index++;
    let to=index;
    while(to<runs.length&&runs[to].start<hit.end)to++;
    if(to===index||runs[index].block!==runs[to-1].block){skipped++;continue;}
    if(value.slice(hit.start,hit.end)===replacement)continue;
    count++;
    // Bound the detached edit before building expanded strings. The link
    // limit permits 2,000 Unicode code points, each up to two UTF-16 units.
    if(count*replacement.length>(rich?200000:4000))
      throw Error(rich?'批注 Markdown 源码不能超过 200000 个字符。':'链接说明不能超过 2000 个字符。');
    for(let i=index;i<to;i++){
      const run=runs[i],el=run.node.parentElement;
      const from=run.lo+Math.max(0,hit.start-run.start);
      const end=run.hi-Math.max(0,run.end-hit.end);
      const inlineCode=rich&&el.closest(code);
      if(inlineCode&&!changedCodes.has(inlineCode)){
        const original=run.node.data;
        changedCodes.set(inlineCode,/^ [\s\S]* $/.test(original)&&!!original.trim());
      }
      const escaped=rich&&el.closest('[data-leafnote-md-kind="escape"]');if(escaped)escapes.add(escaped);
      let insert='';
      if(i===index)insert=rich&&!inlineCode&&!el.closest('pre')?(escapedReplacement??=escapeText(replacement)):replacement;
      const changes=edits.get(run.node)||[];
      changes.push({from,end,insert});edits.set(run.node,changes);
    }
  }
  if(!count)return {count,skipped};
  for(const [node,changes] of edits){
    const pieces=[];let last=0;
    for(const {from,end,insert} of changes){pieces.push(node.data.slice(last,from),insert);last=end;}
    pieces.push(node.data.slice(last));node.data=pieces.join('');
  }
  if(!rich){
    const description=box.textContent;
    if(Array.from(description).length>2000)throw Error('链接说明不能超过 2000 个字符。');
    return {update:{description},count,skipped};
  }
  for(const el of escapes){for(const marker of el.querySelectorAll(token))marker.remove();el.replaceWith(...el.childNodes);}
  for(const [el,padded] of changedCodes){
    for(const marker of el.querySelectorAll(token))marker.remove();
    const body=padded?el.textContent.slice(1,-1):el.textContent;
    el.replaceWith(body?codeLiteral(body):'');
  }
  for(const el of Array.from(box.querySelectorAll(group)).reverse()){
    if(Array.from(el.childNodes).every(node=>node.matches?.(token)||!node.textContent))el.remove();
  }
  const raw=inlineSource(box),rendered=renderMarkdown(raw);
  return {count,skipped,update:validate({commentSource:html(raw),commentHtml:html(rendered),comment:contentText(rendered)})};
}

// Stage edits on detached documents. Only the caller may commit, once, after
// checking that the tab, edit generation and command still match the request.
export async function prepareReplacement(session,reader,criteria,replacement,{current=null,valid=()=>true}={}){
  const updates=new Map(),find=createTextMatcher(criteria);
  let count=0,skipped=0,found=false,lastYield=performance.now();
  for(const candidate of searchCandidates(session,reader,criteria)){
    if(!valid())return null;
    if(current&&candidate.note.id!==current.noteId)continue;
    let hits=objectMatches(candidate,find);
    if(current){
      const hit=Array.from(hits).find(h=>h.start===current.start&&h.end===current.end&&h.fieldText===current.fieldText);
      if(!hit)break;
      hits=[hit];found=true;
    }
    // Avoid parsing the rich source of cards which have no matching visible text.
    const matching=Array.from(hits);
    if(matching.length){
      const result=rewrite(candidate,matching,replacement);
      count+=result.count;skipped+=result.skipped;
      if(result.update)updates.set(candidate.note.id,result.update);
    }
    if(current)break;
    if(performance.now()-lastYield>12){
      await new Promise(resolve=>setTimeout(resolve,0));lastYield=performance.now();
    }
  }
  return valid()?{updates,count,skipped,stale:!!current&&!found}:null;
}
