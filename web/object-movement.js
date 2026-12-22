import {readingPointer,toReading} from './view-rotation.js';
/** Project the latest raw pointer relative to its original grab point. */
export function axisGesture(start, onChange) {
  const origin = readingPointer(start);
  let raw = start, shift = start.shiftKey, axis = 'x';
  function current() {
    const point=readingPointer(raw);
    const dx = Math.abs(point.clientX-origin.clientX), dy = Math.abs(point.clientY-origin.clientY);
    if(dx!==dy) axis = dx>dy?'x':'y';
    return {clientX:shift&&axis==='y'?origin.clientX:point.clientX,
      clientY:shift&&axis==='x'?origin.clientY:point.clientY, axis:shift?axis:null, pointerId:start.pointerId,buttons:raw.buttons};
  }
  function key(event) {
    if(event.key!=='Shift'||event.shiftKey===shift)return;
    shift=event.shiftKey;onChange(current());
  }
  window.addEventListener('keydown',key,true);window.addEventListener('keyup',key,true);
  return {current,point(event){raw=event;shift=event.shiftKey;return current();},close(){
    window.removeEventListener('keydown',key,true);window.removeEventListener('keyup',key,true);
  }};
}

const arrows={ArrowLeft:[-1,0],ArrowRight:[1,0],ArrowUp:[0,-1],ArrowDown:[0,1]};
/** Repeated keys share one geometry preview, finalized before the next user operation. */
export function installObjectNudge(begin) {
  let gesture=null;
  const held=new Set();
  function finish(cancel=false) {
    if(!gesture)return;
    const current=gesture;gesture=null;held.clear();current.finish(cancel);
  }
  window.addEventListener('keydown',event=>{
    if(!arrows[event.key]||event.ctrlKey||event.altKey||event.metaKey||event.isComposing){
      if(event.key!=='Shift')finish(event.key==='Escape');
      return;
    }
    if(event.defaultPrevented||event.target.closest?.('input,textarea,select,button,a[href],[contenteditable="true"],dialog,#annotation-composer,#outline-panel,#pdf-search-panel,[role="menu"]')||
      document.querySelector('dialog[open]'))return;
    gesture ||= begin(event);
    if(!gesture)return;
    event.preventDefault();event.stopImmediatePropagation();held.add(event.key);
    const delta=toReading(...arrows[event.key]);
    gesture.step(delta.x,delta.y);
  },true);
  window.addEventListener('keyup',event=>{if(held.delete(event.key)&&!held.size)finish();},true);
  window.addEventListener('pointerdown',()=>finish(),true);
  window.addEventListener('blur',()=>finish(),true);
  return finish;
}
