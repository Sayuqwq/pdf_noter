// Unwind one layer of an empty line before allowing Backspace to join it.
// Keep neighbouring list items/paragraphs in the same order on both sides.
function splitAround(wrapper,child,middle){
  const tail=wrapper.cloneNode(false);
  if(wrapper.matches('ol')){
    let count=0;
    for(let n=wrapper.firstChild;n;n=n.nextSibling){
      if(n.nodeName==='LI')count++;
      if(n===child)break;
    }
    tail.start=wrapper.start+count;
  }
  while(child.nextSibling)tail.append(child.nextSibling);
  wrapper.after(middle);
  child.remove();
  if(tail.hasChildNodes())middle.after(tail);
  if(!wrapper.hasChildNodes())wrapper.remove();
}

function removeListMarker(item,selection){
  const doc=item.ownerDocument;
  const children=[...item.children].filter(n=>n.matches('ul,ol'));
  for(const child of children)child.remove();
  const only=item.firstElementChild;
  const p=only?.matches('p,div')&&item.children.length===1?only:doc.createElement('p');
  if(p!==only)p.append(...item.childNodes);
  if(!p.firstChild)p.append(doc.createElement('br'));
  const list=item.parentElement;
  splitAround(list,item,p);
  if(children.length)p.after(...children);
  let outer=p;
  while(outer.parentElement?.matches('li,ul,ol')){
    const wrapper=outer.parentElement;
    const marker=doc.createComment('');
    outer.replaceWith(marker);
    if(wrapper.matches('ul,ol')){
      const indent=doc.createElement('blockquote');
      indent.dataset.leafnoteIndent='true';indent.append(outer);outer=indent;
    }
    splitAround(wrapper,marker,outer);
  }
  selection.collapse(p,0);
}

function lineIn(scope,range){
  const walker=scope.ownerDocument.createTreeWalker(scope,NodeFilter.SHOW_ELEMENT|NodeFilter.SHOW_TEXT,{
    acceptNode(n){
      if(n.nodeType===3||n.localName==='br')return NodeFilter.FILTER_ACCEPT;
      return n.matches('ul,ol,table,pre')?NodeFilter.FILTER_REJECT:NodeFilter.FILTER_SKIP;
    }
  });
  let node,text='',caret=0;const runs=[];
  while((node=walker.nextNode())){
    const value=node.nodeType===3?node.data:'\n',start=text.length;
    runs.push({node,start,end:start+value.length});text+=value;
    if(range.startContainer===node)caret=start+range.startOffset;
    else if(range.comparePoint(node,0)<0)caret=text.length;
  }
  const start=text.slice(0,caret).lastIndexOf('\n')+1;
  const end=text.indexOf('\n',caret);
  return {caret,start,text:text.slice(start,end===-1?text.length:end),runs};
}

export function unwindEmptyLine(editor,selection,change){
  if(!selection?.isCollapsed||!selection.rangeCount)return false;
  const r=selection.getRangeAt(0),el=r.startContainer.nodeType===3?r.startContainer.parentElement:r.startContainer;
  const cell=el.closest('td,th'),pre=el.closest('pre');
  const scope=pre||el.closest('p,div,li,td,th,blockquote,h1,h2,h3,h4,h5,h6');
  if(!scope||!editor.contains(scope))return false;
  const {caret,start,text,runs}=lineIn(scope,r);
  const marker=!pre&&/^([\t \u00a0]*)(?:[-*+]\s+(?:\[[ xX]\]\s*)?|\d+[.)]\s+)$/.exec(text);
  if(!marker&&!/^[ \t\u00a0]*$/.test(text))return false;
  const item=el.closest('li');
  if(!pre&&item&&(!cell||cell.contains(item))&&start===0&&
      [...item.childNodes].every(n=>n.nodeType===1&&n.matches('ul,ol')||!n.textContent.trim())){
    change(()=>removeListMarker(item,selection));return true;
  }
  if(text.length){
    const spaces=text.replace(/\u00a0/g,' ');
    // Indentation belongs to the line even if the pointer placed the caret
    // before it. Keep any earlier levels intact.
    const count=marker?text.length-marker[1].length:/(?:\t| {1,4})$/.exec(spaces)?.[0].length;
    if(!count)return false;
    const end=start+text.length,from=end-count;
    const first=runs.find(n=>n.start<=from&&from<n.end),last=runs.find(n=>n.start<end&&end<=n.end);
    if(!first||!last)return false;
    change(()=>{
      const cut=editor.ownerDocument.createRange();
      cut.setStart(first.node,from-first.start);cut.setEnd(last.node,end-last.start);
      cut.deleteContents();selection.collapse(cut.startContainer,cut.startOffset);
    });return true;
  }
  const indent=el.closest('blockquote[data-leafnote-indent]');
  if(!pre&&indent&&(!cell||cell.contains(indent))&&start===0&&!scope.textContent.trim()){
    change(()=>{
      let line=scope;
      if(line===indent){line=editor.ownerDocument.createElement('p');line.append(...indent.childNodes);indent.append(line);}
      while(line.parentElement!==indent)line=line.parentElement;
      const marker=editor.ownerDocument.createComment('');line.replaceWith(marker);
      splitAround(indent,marker,line);selection.collapse(line,0);
    });return true;
  }
  if(cell&&caret===0){
    const prefix=editor.ownerDocument.createRange();prefix.selectNodeContents(cell);prefix.setEnd(r.startContainer,r.startOffset);
    const content=prefix.cloneContents();
    if(!content.textContent&&!content.querySelector('br,pre,table'))return true;
  }
  return false;
}
