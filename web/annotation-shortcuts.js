// Both C taps must belong to the same selected part in the same live tab.
export function bindAnnotationShortcuts({current,step,toggle}) {
  let tap=null;
  const same=(a,b)=>a&&b&&a.session===b.session&&a.id===b.id&&a.part===b.part;
  const reset=()=>{tap=null;};
  const editable=event=>event.defaultPrevented||event.isComposing||event.keyCode===229||
    event.target.isContentEditable||event.target.closest?.('input,textarea,select,button,a[href],[contenteditable="true"],[role="menu"],#pdf-search-panel,#outline-panel,#shell-toolbar');
  function key(event){
    const down=event.type==='keydown',isC=event.key.toLowerCase()==='c';
    if(!isC||event.ctrlKey||event.altKey||event.shiftKey||event.metaKey){
      if(!down)return;
      reset();
      if(event.ctrlKey&&!event.shiftKey&&!event.altKey&&!event.metaKey&&
          (event.key==='ArrowUp'||event.key==='ArrowDown')&&!editable(event)){
        const selected=current();
        if(selected&&step(selected,event.key==='ArrowUp'?-1:1)){
          event.preventDefault();event.stopImmediatePropagation();
        }
      }
      return;
    }
    if(editable(event)){reset();return;}
    if(event.repeat){reset();return;}
    const selected=current();
    if(!selected){reset();return;}
    if(down){
      const second=tap?.released&&same(tap.selected,selected)&&event.timeStamp-tap.time<=400;
      tap={selected,time:event.timeStamp,second,released:false};
    }else if(tap&&!tap.released&&same(tap.selected,selected)){
      if(tap.second&&event.timeStamp-tap.time<=400){
        reset();toggle(selected);
      }else if(event.timeStamp-tap.time<=400)tap.released=true;
      else reset();
    }else reset();
  }
  for(const type of ['keydown','keyup'])window.addEventListener(type,key,true);
  for(const type of ['pointerdown','blur','compositionstart'])window.addEventListener(type,reset,true);
  return reset;
}
