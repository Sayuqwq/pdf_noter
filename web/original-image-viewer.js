import {imageUrl} from './image-formats.js';

export function createOriginalImageViewer(dialog) {
  const image=dialog.querySelector('img');
  let zoom=1, offsetX=0, offsetY=0, fit=1, drag=null, opening=0, previousFocus=null;

  function paint() {
    image.style.width=image.naturalWidth*zoom+'px';
    image.style.height=image.naturalHeight*zoom+'px';
    image.style.left=dialog.clientWidth/2+offsetX+'px';
    image.style.top=dialog.clientHeight/2+offsetY+'px';
  }
  function fitImage() {
    fit=Math.min(1,.75*dialog.clientWidth/image.naturalWidth,.75*dialog.clientHeight/image.naturalHeight);
    zoom=fit;offsetX=0;offsetY=0;paint();
  }
  function point(event) {
    const rect=dialog.getBoundingClientRect();
    return {x:(event.clientX-rect.left)*dialog.clientWidth/rect.width-dialog.clientWidth/2,
      y:(event.clientY-rect.top)*dialog.clientHeight/rect.height-dialog.clientHeight/2};
  }
  function endPan() {
    if(!drag)return;
    const id=drag.id;drag=null;delete dialog.dataset.panning;
    if(dialog.hasPointerCapture(id))dialog.releasePointerCapture(id);
  }
  function close() {
    if(!dialog.open)return;
    opening++;endPan();dialog.close();image.hidden=true;image.removeAttribute('src');
    if(previousFocus?.isConnected)previousFocus.focus({preventScroll:true});
    previousFocus=null;
  }
  async function open(note) {
    if(dialog.open)close();
    const request=++opening;
    previousFocus=document.activeElement;
    image.hidden=true;dialog.showModal();dialog.focus({preventScroll:true});
    image.src=imageUrl(note);
    try {await image.decode();}
    catch {
      if(request!==opening)return;
      close();throw new Error('无法打开原图。');
    }
    if(request!==opening)return;
    fitImage();image.hidden=false;
  }
  // Run before the reader's window-level shortcuts and Ctrl+wheel handler.
  // Native dialog focus and Tab traversal still work inside the viewer.
  for(const type of ['keydown','keyup','contextmenu','wheel','pointerdown','pointermove','pointerup','pointercancel','dblclick']) {
    window.addEventListener(type,event=>{
      if(!dialog.open||!dialog.contains(event.target))return;
      event.stopImmediatePropagation();
      if(type==='wheel'){
        event.preventDefault();
        if(image.hidden||!event.deltaY)return;
        const p=point(event),unit=event.deltaMode===1?16:event.deltaMode===2?dialog.clientHeight:1;
        const next=Math.max(fit/8,Math.min(32,zoom*Math.exp(-event.deltaY*unit*.002)));
        offsetX=p.x-(p.x-offsetX)*next/zoom;offsetY=p.y-(p.y-offsetY)*next/zoom;
        zoom=next;paint();
        if(drag)Object.assign(drag,p,{offsetX,offsetY});
      }else if(type==='contextmenu'){event.preventDefault();}
      else if((type==='keydown'&&event.key==='Escape')||(type==='dblclick'&&event.button===0)){event.preventDefault();close();}
      else if(type==='keydown'&&(event.ctrlKey||event.metaKey)){event.preventDefault();}
      else if(type==='pointerdown'&&event.button===2&&!drag){
        event.preventDefault();drag={id:event.pointerId,...point(event),offsetX,offsetY};
        dialog.dataset.panning='';dialog.setPointerCapture(event.pointerId);
      }else if(drag&&event.pointerId===drag.id){
        if(type==='pointermove'&&(event.buttons&2)){
          const p=point(event);offsetX=drag.offsetX+p.x-drag.x;offsetY=drag.offsetY+p.y-drag.y;paint();
        }else if(type==='pointerup'||type==='pointercancel'||type==='pointermove')endPan();
      }
    },{capture:true,passive:false});
  }
  dialog.querySelector('button').addEventListener('click',close);
  dialog.addEventListener('cancel',event=>{event.preventDefault();close();});
  dialog.addEventListener('lostpointercapture',endPan);
  window.addEventListener('blur',endPan);
  window.addEventListener('resize',()=>{if(dialog.open&&!image.hidden)fitImage();});
  return {open,close};
}
