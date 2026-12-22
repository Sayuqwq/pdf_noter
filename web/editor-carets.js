import {readingBounds,readingFragments,screenRect} from './view-rotation.js';
import {unstyle} from './note-editor/markdown.js';
import {elementAt} from './editor-source-dom.js';
import {unwindEmptyLine} from './editor-empty-line.js';
import {inlineNewlineRange,insertInlineNewline} from './editor-line-break.js';

// Chromium displays one native selection. The other positions use the same
// source bookmarks as Undo and paint outside the editable document.
export function attachEditorCarets(editor,{selection,controller,caretLayer,onError}) {
  const doc=editor.ownerDocument,frame=editor.parentElement;
  const layer=doc.createElement('span');
  layer.setAttribute('aria-hidden','true');caretLayer.append(layer);
  let extras=[];
  function rangeOf(pair){
    const a=controller.position(pair[0]),b=controller.position(pair[1]),r=doc.createRange();
    r.setStart(...a);r.collapse(true);
    if(r.comparePoint(...b)<0)r.setStart(...b);else r.setEnd(...b);
    return r;
  }
  const bookmark=r=>[controller.capturePoint(r.startContainer,r.startOffset),controller.capturePoint(r.endContainer,r.endOffset)];
  function positions(){
    const primary=controller.bookmark();
    return primary?[primary,...extras]:[];
  }
  function paint(){
    if(!extras.length){if(layer.firstChild)layer.replaceChildren();return;}
    const view=readingBounds(editor),fragment=doc.createDocumentFragment();
    for(const pair of extras){
      const r=rangeOf(pair);
      let rects=Array.from(readingFragments(r));
      if(r.collapsed&&!rects.some(box=>box.height)){
        const el=elementAt(r.startContainer);
        if(el!==editor){
          const b=readingBounds(el),scale=view.height/editor.offsetHeight;
          rects=[{left:b.left,top:b.top,right:b.left,bottom:b.top+Math.min(b.height,(parseFloat(getComputedStyle(el).lineHeight)||16)*scale)}];
        }
      }
      for(const b of rects){
        const left=Math.max(view.left,b.left),right=Math.min(view.right,r.collapsed?b.left+1.5:b.right);
        const top=Math.max(view.top,b.top),bottom=Math.min(view.bottom,b.bottom);
        if(right<=left||bottom<=top)continue;
        const mark=doc.createElement('i');
        mark.className=r.collapsed?'editor-extra-caret':'editor-extra-range';
        const frame=screenRect({left,top,right,bottom});
        Object.assign(mark.style,{left:frame.left+'px',top:frame.top+'px',width:(frame.right-frame.left)+'px',height:(frame.bottom-frame.top)+'px'});
        fragment.append(mark);
      }
    }
    layer.replaceChildren(fragment);
  }
  function set(pairs){
    if(!pairs.length){extras=[];paint();return;}
    const unique=[],seen=new Set();
    for(const pair of pairs){
      const key=pair.map(p=>p.item!=null?'i'+p.item+':'+p.after:p.idx+':'+p.pos).join('/');
      if(!seen.has(key)){unique.push(pair);seen.add(key);}
    }
    controller.restore(unique[0]);extras=unique.slice(1);controller.reveal();paint();
  }
  function single(){
    if(!extras.length)return false;
    extras=[];paint();return true;
  }
  const cellOf=node=>elementAt(node)?.closest('td,th');
  function pickCells(){
    const pairs=[],seen=new Set();
    for(const pair of positions()){
      const [node]=controller.position(pair[1]),cell=cellOf(node);
      if(!cell||seen.has(cell))continue;
      seen.add(cell);const r=doc.createRange();r.selectNodeContents(cell);pairs.push(bookmark(r));
    }
    if(pairs.length)set(pairs);else {extras=[];paint();}
    return pairs.length>0;
  }
  function edit(kind,value='',distribute=false){
    const points=positions();if(!points.length)return;
    const breaks=(kind==='paragraph'||kind==='line')?points.map(p=>inlineNewlineRange(rangeOf(p))):[];
    controller.change(()=>{
      // Keep raw heading prefixes and delimiters while DOM ranges are live.
      // The controller decorates once after every caret has been updated.
      unstyle(editor);
      const entries=points.map((p,id)=>({r:rangeOf(p),id})).sort((a,b)=>a.r.compareBoundaryPoints(Range.START_TO_START,b.r));
      const groups=[];
      for(const entry of entries){
        const last=groups.at(-1);
        if(last&&last.r.isPointInRange(entry.r.startContainer,entry.r.startOffset)){
          if(last.r.compareBoundaryPoints(Range.END_TO_END,entry.r)<0)last.r.setEnd(entry.r.endContainer,entry.r.endOffset);
          last.id=Math.min(last.id,entry.id);
        }else groups.push(entry);
      }
      const lines=value.split('\n'),s=selection();
      for(let i=groups.length-1;i>=0;i--){
        const group=groups[i],r=group.r,cell=cellOf(r.startContainer);
        s.removeAllRanges();s.addRange(r);
        if(kind==='text'){
          const str=distribute&&lines.length===groups.length?lines[i]:value;
          r.deleteContents();
          if(str){
            const text=doc.createTextNode(str);r.insertNode(text);s.collapse(text,text.length);
          }else s.collapse(r.startContainer,r.startOffset);
        }else if(kind==='paragraph'||kind==='line'){
          if(breaks[group.id])insertInlineNewline(s);
          else if(cell&&kind==='paragraph'){
            globalThis.LeafTables.key(editor,s,{key:'Enter',preventDefault(){}});
          }else if(elementAt(r.startContainer).closest('pre')){
            doc.execCommand('insertText',false,'\n');
          }else doc.execCommand(kind==='paragraph'?'insertParagraph':'insertLineBreak');
        }else if(!(kind==='back'&&unwindEmptyLine(editor,s,fn=>fn()))){
          if(r.collapsed&&cell){
            const segment=doc.createRange();segment.selectNodeContents(cell);
            if(kind==='back')segment.setEnd(r.startContainer,r.startOffset);else segment.setStart(r.endContainer,r.endOffset);
            if(!segment.toString()&&!segment.cloneContents().querySelector('br'))continue;
          }
          doc.execCommand(kind==='back'?'delete':'forwardDelete');
        }
        group.r=s.getRangeAt(0).cloneRange();
      }
      set(groups.sort((a,b)=>a.id-b.id).map(g=>bookmark(g.r)));
    });
  }
  function intercept(e){e.preventDefault();e.stopImmediatePropagation();}
  function pointer(e){
    if(e.button!==0||controller.composing)return;
    if(!e.altKey||e.ctrlKey||e.metaKey){single();return;}
    const tree=editor.getRootNode(),hit=doc.caretPositionFromPoint(e.clientX,e.clientY,tree.host?{shadowRoots:[tree]}:{});
    if(!hit||!editor.contains(hit.offsetNode))return;
    intercept(e);
    const points=positions(),p=controller.capturePoint(hit.offsetNode,hit.offset);
    const at=points.findIndex(pair=>pair[0].idx===p.idx&&pair[0].pos===p.pos&&
      pair[1].idx===p.idx&&pair[1].pos===p.pos&&pair[1].item===p.item&&pair[1].after===p.after);
    if(at<0)points.push([p,{...p}]);else if(points.length>1)points.splice(at,1);
    editor.focus({preventScroll:true});set(points);
  }
  function key(e){
    if(e.isComposing||controller.composing||e.keyCode===229)return;
    const mod=e.ctrlKey||e.metaKey;
    if(mod&&!e.altKey&&!e.shiftKey&&e.key.toLowerCase()==='a'){
      if(pickCells())intercept(e);return;
    }
    if(!extras.length)return;
    if(e.key==='Escape'){intercept(e);single();return;}
    if(e.altKey)return;
    if(e.key.startsWith('Arrow')){
      intercept(e);
      const s=selection(),direction={ArrowLeft:'left',ArrowRight:'right',ArrowUp:'backward',ArrowDown:'forward'}[e.key];
      const pairs=positions().map(pair=>{
        controller.restore(pair);
        s.modify(e.shiftKey?'extend':'move',direction,['ArrowUp','ArrowDown'].includes(e.key)?'line':mod?'word':'character');
        return controller.bookmark()||pair;
      });
      set(pairs);return;
    }
    if(mod)return;
    if(['Backspace','Delete','Enter'].includes(e.key)){
      intercept(e);edit(e.key==='Enter'?(e.shiftKey?'line':'paragraph'):e.key==='Delete'?'forward':'back');
    }
  }
  const events=new AbortController(),opts={capture:true,signal:events.signal};
  function listen(type,fn){
    frame.addEventListener(type,e=>{
      if(!editor.contains(e.target))return;
      try{fn(e);}catch(error){onError(error);}
    },opts);
  }
  listen('pointerdown',pointer);
  listen('keydown',key);
  listen('beforeinput',e=>{
    if(!extras.length||controller.composing||controller.writing||e.isComposing||!e.cancelable)return;
    const kind={insertText:'text',insertReplacementText:'text',deleteContentBackward:'back',
      deleteContentForward:'forward',insertParagraph:'paragraph',insertLineBreak:'line'}[e.inputType];
    if(kind){intercept(e);edit(kind,e.data||'');}
  });
  listen('paste',e=>{
    if(!extras.length||controller.composing||!e.clipboardData)return;
    intercept(e);const text=e.clipboardData.getData('text/plain').replace(/\r\n?/g,'\n');
    if(text){globalThis.LeafMarkdown.validate({comment:text});edit('text',text,true);}
  });
  const api={extra:()=>extras,restore(value){extras=structuredClone(value);paint();},
    insert:text=>edit('text',text),single,paint,destroy(){events.abort();layer.remove();}};
  controller.setCarets(api);
  return api;
}
