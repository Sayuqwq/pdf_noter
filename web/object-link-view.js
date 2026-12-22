import {readingBounds,readingPointer,readingClient,screenRect} from './view-rotation.js';
import {createObjectTarget,resolveObjectTarget} from './object-targets.js';

/** Hit-test foreground board controls before underlying PDF text and ink. */
function targetsAt(event,reader,notes,excludedId) {
  if(event.target.closest('#annotation-composer'))return [];
  const control=event.target.closest('.position-link,.note-card,.image-object');
  if(control){
    const id=control.dataset.noteId||control.dataset.id;
    if(id===excludedId)return [];
    const part=control.matches('.position-link')?'link':control.matches('.image-object')?'image':'card';
    const note=notes.find(n=>n.id===id);
    return note?[{note,part,control}]:[];
  }
  const page=event.target.closest('.pdf-page');
  if(!page)return [];
  const box=readingBounds(page),x=readingPointer(event).clientX,y=readingPointer(event).clientY;
  return reader.sourceHits(Number(page.dataset.pageIndex),(x-box.left)/box.width,(y-box.top)/box.height,box.width)
    .map(note=>({note,part:'source'}));
}

export function pickObjectTarget(event,{reader,notes,showPicker},choose,excludedId) {
  const hits=targetsAt(event,reader,notes,excludedId);
  if(hits.length>1){
    showPicker(hits.map(h=>h.note.id),{x:readingPointer(event).clientX,y:readingPointer(event).clientY},id=>choose(createObjectTarget(notes.find(n=>n.id===id),'source')));
  }else if(hits.length)choose(createObjectTarget(hits[0].note,hits[0].part));
}

/** Screen-space frames also cover source marks with merged/invisible paint layers. */
export function trackObjectHover({viewport,reader,getNotes,rectsFor,excludedId}) {
  const layer=document.createElement('div'),count=document.createElement('span');
  layer.className='object-target-hover';layer.setAttribute('aria-hidden','true');
  count.className='object-target-overlaps';layer.append(count);count.hidden=true;
  document.documentElement.append(layer);
  let point=null,frame=0;
  function render(){
    frame=0;
    const target=point&&document.elementFromPoint(point.clientX,point.clientY);
    const hits=target&&viewport.contains(target)?targetsAt({...readingClient(point),target},reader,getNotes(),excludedId):[];
    const boxes=hits.flatMap(({note,control})=>control?[control.getBoundingClientRect()]:rectsFor(note).map(screenRect));
    const clip=viewport.getBoundingClientRect();
    layer.style.clipPath='inset('+Math.max(0,clip.top)+'px '+Math.max(0,innerWidth-clip.right)+'px '+Math.max(0,innerHeight-clip.bottom)+'px '+Math.max(0,clip.left)+'px)';
    while(layer.children.length>boxes.length+1)layer.lastElementChild.remove();
    boxes.forEach((box,i)=>{
      const el=layer.children[i+1]||layer.appendChild(document.createElement('i'));
      Object.assign(el.style,{left:box.left+'px',top:box.top+'px',width:box.width+'px',height:box.height+'px'});
    });
    count.hidden=hits.length<2;
    if(!count.hidden){
      count.textContent=String(hits.length);
      Object.assign(count.style,{left:(point.clientX+11)+'px',top:(point.clientY-14)+'px'});
    }
  }
  function schedule(){if(!frame)frame=requestAnimationFrame(render);}
  function move(e){point={clientX:e.clientX,clientY:e.clientY};schedule();}
  function leave(){point=null;schedule();}
  window.addEventListener('pointermove',move,true);
  document.documentElement.addEventListener('pointerleave',leave);
  viewport.addEventListener('scroll',schedule,{passive:true});
  window.addEventListener('resize',schedule);
  return ()=>{
    window.removeEventListener('pointermove',move,true);
    document.documentElement.removeEventListener('pointerleave',leave);
    viewport.removeEventListener('scroll',schedule);window.removeEventListener('resize',schedule);
    cancelAnimationFrame(frame);layer.remove();
  };
}

/** Reveal just the referenced part. A caption may be on another page than its mark. */
export function navigateObject(target,{getSession,workspace,navigator,prepare,rectsFor,
  select,history,saveView,revealSource,notify,valid,preserveFocus=false,onArrive,beforeFlight,selectForShortcut=false}) {
  const session=getSession();
  let resolved=resolveObjectTarget(session.notes,target);
  if(!resolved){notify('链接目标暂不可用，可右击链接重新定位');return false;}
  if(!prepare())return false;
  resolved=resolveObjectTarget(session.notes,target);
  if(!resolved){notify('链接目标暂不可用，可右击链接重新定位');return false;}
  const {note,part}=resolved,onPdf=part==='source'||(part==='image'&&note.surface!=='notes');
  const restore=onPdf?revealSource(note.pageIndex,note):null;
  const rects=rectsFor(note,part).filter(r=>r&&r.right>r.left&&r.bottom>r.top);
  if(!rects.length){restore?.();notify('当前视图中无法定位该对象');return false;}
  let left=Infinity,top=Infinity,right=-Infinity,bottom=-Infinity;
  for(const r of rects){left=Math.min(left,r.left);right=Math.max(right,r.right);top=Math.min(top,r.top);bottom=Math.max(bottom,r.bottom);}
  const viewport=workspace.viewport,view=readingBounds(viewport),ratio=workspace.ratio();
  if(selectForShortcut&&rects.some(r=>r.left<view.right&&r.right>view.left&&r.top<view.bottom&&r.bottom>view.top)){
    select(note.id,part);restore?.();return true;
  }
  const centerX=left+Math.min(right-left,view.width*.9)/2,centerY=top+Math.min(bottom-top,view.height*.9)/2;
  const destination={left:viewport.scrollLeft+(centerX-(view.left+view.right)/2)/ratio,top:viewport.scrollTop+(centerY-(view.top+view.bottom)/2)/ratio};
  if(beforeFlight||selectForShortcut){
    const focus=preserveFocus?viewport.ownerDocument?.activeElement:null;
    select(note.id,part);
    if(focus?.isConnected&&focus!==viewport.ownerDocument.activeElement)focus.focus({preventScroll:true});
    beforeFlight?.();
  }
  history.record();
  navigator.start(destination,{preserveFocus,valid:()=>session===getSession()&&valid()&&session.notes.includes(note),cancelled:()=>restore?.(),
    done:()=>{if(!beforeFlight&&!selectForShortcut)select(note.id,part);restore?.();history.record();saveView();onArrive?.(resolved);}});
  return true;
}
