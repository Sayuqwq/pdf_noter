import {readingBounds,readingFragments} from './view-rotation.js';
import {projectSearchText} from './search-object-text.js';

const fields={body:'.card-body',description:'.position-link-description'};
const control='.note-card,.position-link';
const normal='pdf-noter-search',current='pdf-noter-search-current';

// Native highlights leave editable HTML, text selection and card gestures intact.
export function createObjectSearchMarks(board,nodeFor,onPick) {
  const registry=globalThis.CSS?.highlights;
  if(!registry||!board)return {update(){},reveal(){}};
  const common=new Highlight(),chosen=new Highlight();
  chosen.priority=1;
  let results=null,count=0,selected=-1;
  const byId=new Map(),ranges=new Map();
  let revealed=null;
  function resetLink(){
    if(!revealed)return;
    revealed.classList.remove('show-search-occurrence');
    revealed.scrollLeft=0;revealed.scrollTop=0;
    revealed.parentElement.scrollTop=0;
    revealed=null;
  }
  const observer=new MutationObserver(records=>{
    const changed=new Set();
    function recordControl(element){
      const id=element?.dataset?.noteId||element?.dataset?.id;
      if(byId.has(id))changed.add(id);
    }
    for(const record of records){
      const target=record.target.nodeType===1?record.target:record.target.parentElement;
      const owner=target?.closest(control);
      if(owner){recordControl(owner);continue;}
      for(const node of [...record.addedNodes,...record.removedNodes]){
        if(node.nodeType!==1)continue;
        if(node.matches(control))recordControl(node);
        else node.querySelectorAll(control).forEach(recordControl);
      }
    }
    for(const id of changed)refresh(id);
  });
  function refresh(id){
    const entries=byId.get(id);
    const node=nodeFor(results[entries[0]]);
    const projections=new Map();
    for(const index of entries){
      const old=ranges.get(index);
      if(old){common.delete(old);chosen.delete(old);ranges.delete(index);}
      const hit=results[index];
      if(!projections.has(hit.field)){
        const field=node?.querySelector(fields[hit.field]);
        projections.set(hit.field,field&&projectSearchText(field,true));
      }
      const projection=projections.get(hit.field);
      // If the user edits the object, retain the result list but never paint an
      // old offset onto unrelated text.
      if(!projection||projection.text!==hit.fieldText)continue;
      const range=projection.range(hit.start,hit.end);
      if(range){ranges.set(index,range);common.add(range);if(index===selected)chosen.add(range);}
    }
  }
  function reset(){
    resetLink();observer.disconnect();byId.clear();ranges.clear();common.clear();chosen.clear();
    registry.delete(normal);registry.delete(current);count=0;selected=-1;
  }
  function update(rows,index){
    if(rows!==results||rows.length<count){reset();results=rows;}
    const touched=new Set();
    for(;count<rows.length;count++){
      const hit=rows[count];
      if(!hit.field)continue;
      if(!byId.has(hit.noteId))byId.set(hit.noteId,[]);
      byId.get(hit.noteId).push(count);touched.add(hit.noteId);
    }
    if(touched.size){
      if(!registry.has(normal)){
        registry.set(normal,common);registry.set(current,chosen);
        observer.observe(board,{subtree:true,characterData:true,childList:true});
      }
      for(const id of touched)refresh(id);
    }
    if(index!==selected){resetLink();selected=index;chosen.clear();if(ranges.has(index))chosen.add(ranges.get(index));}
  }
  board?.addEventListener('click',event=>{
    if(!byId.size||event.button!==0||event.shiftKey||event.altKey||event.ctrlKey||event.metaKey||!getSelection()?.isCollapsed)return;
    const node=event.target.closest?.(control);
    if(!node||node.dataset.suppressNextClick)return;
    const entries=byId.get(node.dataset.noteId||node.dataset.id);
    if(!entries)return;
    for(const index of entries){
      const rects=ranges.get(index)?.getClientRects();
      if(rects&&Array.from(rects).some(r=>event.clientX>=r.left&&event.clientX<r.right&&event.clientY>=r.top&&event.clientY<r.bottom)){
        onPick(index);return;
      }
    }
  },true);
  function reveal(index){
    // A result can mount its own control synchronously in the navigation
    // command, before the board's MutationObserver has seen the insertion.
    if(!ranges.has(index)&&results?.[index]?.field)refresh(results[index].noteId);
    const range=ranges.get(index);
    if(!range)return;
    // Move only nested content scrollports. scrollIntoView would also move the
    // shared reader before its navigation animation starts.
    const field=range.startContainer.parentElement;
    const link=field.closest('.position-link-title,.position-link-description');
    if(link){revealed=link;link.classList.add('show-search-occurrence');}
    for(const [port,vertical] of [[field.closest('.table-scroll'),false],[field.closest('.card-scroll'),true],
      [link,false],[link?.parentElement,true]]){
      if(!port)continue;
      const r=readingFragments(range)[0],clip=readingBounds(port);
      if(!r||!clip.height||!clip.width)continue;
      if(vertical)port.scrollTop+=(r.top<clip.top?r.top-clip.top:Math.max(0,r.bottom-clip.bottom))*port.offsetHeight/clip.height;
      else port.scrollLeft+=(r.left<clip.left?r.left-clip.left:Math.max(0,r.right-clip.right))*port.offsetWidth/clip.width;
    }
  }
  return {update,reveal};
}
