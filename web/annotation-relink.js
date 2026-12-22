/** Temporary pointer mode. Only a completed click changes the document. */
export function createAnnotationRelink({workspace,getSession,onCommit,onCancel=()=>{}}) {
  let active=null,pointer=null,swallow=false;
  const viewport=workspace.viewport;
  const target=event=>event.target.closest?.('.note-card,.position-link,#annotation-composer[data-note-id]');
  function cancel() {
    pointer=null;swallow=false;
    if(!active)return;
    active=null;delete viewport.dataset.relinkSource;onCancel();
  }
  function start(sourceId) {
    cancel();active={session:getSession(),sourceId};
    viewport.dataset.relinkSource=sourceId;
  }
  window.addEventListener('pointerdown',event=>{
    swallow=false;
    if(!active||event.button!==0)return;
    if(active.session!==getSession()){cancel();return;}
    if(!viewport.contains(event.target)||event.target.closest('.card-meta-float')){cancel();return;}
    const card=target(event);
    if(!card||!viewport.contains(card))return;
    event.preventDefault();event.stopImmediatePropagation();
    pointer={run:active,id:event.pointerId,cardId:card.dataset.id||card.dataset.noteId,
      x:event.clientX,y:event.clientY,moved:false};
  },true);
  window.addEventListener('pointermove',event=>{
    if(!pointer||pointer.id!==event.pointerId)return;
    if(Math.hypot(event.clientX-pointer.x,event.clientY-pointer.y)>5)pointer.moved=true;
    event.preventDefault();event.stopImmediatePropagation();
  },true);
  window.addEventListener('pointerup',event=>{
    if(!pointer||pointer.id!==event.pointerId||event.button!==0)return;
    event.preventDefault();event.stopImmediatePropagation();
    const click=pointer,card=target(event);pointer=null;
    if(click.moved||Math.hypot(event.clientX-click.x,event.clientY-click.y)>5||
      !card||!viewport.contains(card)||(card.dataset.id||card.dataset.noteId)!==click.cardId)return;
    if(active!==click.run||active.session!==getSession()){cancel();return;}
    const run=active;
    if(onCommit(run.session,run.sourceId,click.cardId)!==false)cancel();
    // Mutating the document may replace the clicked node before native click.
    // The next pointerdown clears this even if no click is generated.
    swallow=true;
  },true);
  window.addEventListener('pointercancel',()=>{pointer=null;swallow=false;},true);
  window.addEventListener('click',event=>{
    if(!swallow||event.button!==0)return;
    swallow=false;event.preventDefault();event.stopImmediatePropagation();
  },true);
  window.addEventListener('keydown',event=>{
    if(!active||event.key!=='Escape')return;
    event.preventDefault();event.stopImmediatePropagation();cancel();
  },true);
  window.addEventListener('blur',cancel);
  document.addEventListener('visibilitychange',()=>{if(document.hidden)cancel();});
  return {start,cancel,get active(){return !!active;}};
}
