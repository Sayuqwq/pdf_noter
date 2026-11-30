// Strip preview spans first. LeafNote otherwise completes any cloned partial
// decoration, which invents Markdown delimiters outside the selected range.
export function selectedSource(range) {
  const M = globalThis.LeafMarkdown;
  return M.clipboard(M.strip(range.cloneContents()));
}

function writeSource(data, output) {
  data.setData('text/plain', output.text);
  data.setData('text/html', output.html);
  data.setData(globalThis.LeafMarkdown.clipboardType, JSON.stringify({version:1, source:output.source}));
}

/** Bound a collapsed caret to one logical line and an explicit selection to its source. */
export function attachLineClipboard(editor,{selection,controller,clipboardBlock,onError}) {
  const doc=editor.ownerDocument,R=globalThis.LeafRichText,M=globalThis.LeafMarkdown;
  const blocks='p,div,li,td,th,pre,blockquote,'+M.headingSelector;
  let composing=false;
  editor.addEventListener('compositionstart',()=>{composing=true;});
  editor.addEventListener('compositionend',()=>{composing=false;});
  function lineRange(original,scope){
    // DOM hard breaks define lines, independent of card width, zoom and soft
    // wrapping. Nested blocks are boundaries, never part of their parent's line.
    let start=[scope,0],found=null;
    function boundary(end,exclusive=true){
      const range=doc.createRange();range.setStart(...start);range.setEnd(...end);
      const edge=range.cloneRange();edge.collapse(false);
      if(!found&&!range.collapsed&&range.isPointInRange(original.startContainer,original.startOffset)&&
        (!exclusive||original.compareBoundaryPoints(Range.START_TO_START,edge)<0))found=range;
      start=end;
    }
    function visit(parent){
      for(const [index,child] of [...parent.childNodes].entries()){
        if(found)return;
        if(child.nodeType===3){
          for(const match of child.data.matchAll(/\r\n|[\r\n]/g))boundary([child,match.index+match[0].length]);
        }else if(child.nodeName==='BR')boundary([parent,index+1]);
        else if(child.nodeType===1){
          if(child.matches(blocks+',table,ul,ol,hr')){boundary([parent,index]);start=[parent,index+1];}
          else visit(child);
        }
      }
    }
    visit(scope);if(!found)boundary([scope,scope.childNodes.length],false);
    return found;
  }
  function handle(event){
    const s=selection();if(!s?.rangeCount)return;
    if(clipboardBlock?.())return; // Chromium can collapse an explicitly selected empty table.
    const original=s.getRangeAt(0).cloneRange();if(!editor.contains(original.commonAncestorContainer))return;
    if(!original.collapsed){
      event.preventDefault();event.stopImmediatePropagation();
      if(composing||!event.clipboardData)return;
      try{
        writeSource(event.clipboardData,selectedSource(original));
        if(event.type==='cut')controller.change(()=>doc.execCommand('delete'));
      }catch(error){onError(error);}
      return;
    }
    const element=original.startContainer.nodeType===1?original.startContainer:original.startContainer.parentElement;
    const scope=element.closest(blocks)||editor;
    if(scope!==editor&&!editor.contains(scope))return;
    event.preventDefault();event.stopImmediatePropagation();
    if(composing||controller.atBlockEdge()||!event.clipboardData)return;
    try {
      const range=lineRange(original,scope);if(!range||range.collapsed)return;
      const prefix=doc.createRange(),suffix=doc.createRange();prefix.selectNodeContents(scope);prefix.setEnd(range.startContainer,range.startOffset);suffix.selectNodeContents(scope);suffix.setStart(range.endContainer,range.endOffset);
      const whole=scope!==editor&&scope.matches('p,div,li,'+M.headingSelector)&&!scope.querySelector(blocks+',table,ul,ol,hr')&&!R.codeText(prefix.cloneContents())&&!R.codeText(suffix.cloneContents());
      if(whole)range.selectNode(scope);
      const holder=doc.createElement('div');let fragment=range.cloneContents();
      const ancestor=range.commonAncestorContainer.nodeType===1?range.commonAncestorContainer:range.commonAncestorContainer.parentElement;
      if(!ancestor.closest('[data-leafnote-md-token]'))for(let p=ancestor;p&&p!==editor;p=p.parentElement)if(p.hasAttribute('data-leafnote-md')){const wrapper=p.cloneNode(false);wrapper.append(fragment);fragment=wrapper;}
      if(whole&&scope.matches('li')&&scope.parentElement.matches('ul,ol')){const list=scope.parentElement.cloneNode(false);list.append(fragment);fragment=list;}
      holder.append(fragment);const output=M.clipboard(holder);
      writeSource(event.clipboardData,output);
      // Serialize first: failure must leave content and the original caret intact.
      if(event.type==='cut')controller.change(()=>{
        s.removeAllRanges();s.addRange(range);
        if(whole){
          const next=scope.nextSibling,previous=scope.previousSibling,parent=scope.parentNode;scope.remove();const caret=doc.createRange();
          if(next){caret.selectNodeContents(next);caret.collapse(true);}else if(previous){caret.selectNodeContents(previous);caret.collapse(false);}else{const p=doc.createElement('p');p.append(doc.createElement('br'));parent.append(p);caret.setStart(p,0);caret.collapse(true);}
          s.removeAllRanges();s.addRange(caret);
        }else doc.execCommand('delete');
      });
    }catch(error){onError(error);}
  }
  editor.addEventListener('copy',handle,true);editor.addEventListener('cut',handle,true);
}
