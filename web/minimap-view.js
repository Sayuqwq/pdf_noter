import {mapGeometry,firstMapRow,clamp} from './minimap-layout.js';
import {thumbnailKey,pageMarks} from './minimap-pages.js';

export function createMinimapView(panel, reader, workspace, dockedViewportWidth) {
  const track=panel.querySelector('.minimap-track'),strip=track.querySelector('.minimap-strip');
  const paperViewport=track.querySelector('.minimap-paper-viewport'),slider=track.querySelector('.minimap-slider');
  const viewport=workspace.viewport, cache=reader.minimapPages;
  const slots=new Map();
  let plan=null, metrics=null, frame=0, timer=0, dueAt=0, pendingSlot=null, loading=null;
  let lastOffset=0, direction=1, noteIndex=null, renditionDirty=false;

  function suspend() {
    clearTimeout(timer);timer=0;pendingSlot=null;
    loading?.controller.abort();
  }
  function reset() {
    suspend();cancelAnimationFrame(frame);frame=0;
    plan=null;metrics=null;noteIndex=null;lastOffset=0;direction=1;renditionDirty=false;
    slots.clear();cache.visiblePages.clear();strip.replaceChildren();
    cache.trim(0);slider.hidden=true;
  }
  function indexNotes(pages=null) {
    if(!pages&&noteIndex)return;
    if(!noteIndex)noteIndex=new Map();
    if(pages)for(const page of pages)noteIndex.delete(page);
    for(const note of reader.annotations){
      if(pages&&!pages.has(note.pageIndex))continue;
      if(!['ink','highlight','region','image'].includes(note.type)||note.surface==='notes')continue;
      if(!noteIndex.has(note.pageIndex))noteIndex.set(note.pageIndex,[]);
      noteIndex.get(note.pageIndex).push(note);
    }
  }
  function blocked() {
    return panel.hidden || document.hidden || reader.interactiveZoom || workspace.cameraActive;
  }
  function display(slot,item) {
    const old=slot.thumbnail?.image, next=item?.image;
    if(next && next.parentNode!==slot.el) {
      if(old?.parentNode===slot.el)old.replaceWith(next);
      else slot.el.prepend(next);
    }else if(!next && old?.parentNode===slot.el)old.remove();
    slot.thumbnail=item;
  }
  // One small request at a time. Missing visible pixels bypass the idle wait;
  // speculative work yields to the reader and never blocks a ready cache hit.
  function requestNext() {
    if(loading || blocked() || !reader.document)return;
    const now=performance.now(), dragging=track.hasAttribute('data-drag');
    let next=null,priority=Infinity,wake=Infinity;
    for(const slot of slots.values()){
      if(slot.thumbnail && slot.thumbnail.image.parentNode!==slot.el)display(slot,cache.best(reader.document,slot.page,slot.width));
      const thumbnail=slot.thumbnail;
      const painted=thumbnail?.image.parentNode===slot.el;
      if(dragging && (painted || slot.priority!==0))continue;
      if(painted && thumbnail.refined===!!slot.page.refined && thumbnail.width>=slot.width)continue;
      if(slot.retryAt>now){wake=Math.min(wake,slot.retryAt);continue;}
      const rank=painted?3:slot.priority;
      if(rank<priority || (rank===priority && slot.distance<next.distance)){
        next=slot;priority=rank;
      }
    }
    if(next)wake=now+(reader.translation?.waitingForPixels?40:priority>0 && (reader.activeJobs||reader.queue.length)?32:0);
    if(timer && next===pendingSlot && dueAt<=wake)return;
    clearTimeout(timer);timer=0;pendingSlot=next;
    if(!Number.isFinite(wake))return;
    dueAt=wake;
    timer=setTimeout(()=>{
      timer=0;pendingSlot=null;
      if(blocked())return;
      if(next && reader.translation?.waitingForPixels){requestNext();return;}
      if(next && slots.get(next.page.index)===next)load(next);
      else requestNext();
    },Math.max(0,wake-now));
  }
  async function load(slot) {
    const {page,width}=slot, doc=reader.document;
    const job=loading={slot,revision:page.revision,refined:!!page.refined,controller:new AbortController()};
    try {
      const item=await cache.load(doc,page,width,job.controller.signal,()=>reader.minimapAvailable());
      if(job.controller.signal.aborted || reader.document!==doc || slots.get(page.index)!==slot)return;
      if(item)display(slot,cache.best(doc,slot.page,slot.width));
      else slot.retryAt=performance.now()+1000;
    }catch{
      if(!job.controller.signal.aborted)slot.retryAt=performance.now()+3000;
    }finally{
      loading=null;requestNext();
    }
  }
  function place(g,moving=false) {
    slider.hidden=g.thumbRange<1||g.travel<=0;
    if(!slider.hidden){
      // Paint at the real thumb height. Scaling a 1px layer magnifies device-pixel rounding.
      slider.style.height=moving?'100%':`${g.height/metrics.track*100}%`;
      const offset=`translateY(${g.slider+g.height-metrics.track}px)`;
      slider.style.transform=moving?`${offset} scaleY(${g.height/metrics.track})`:offset;
    }
    const percentage=String(Math.round(100*g.progress));
    if(track.getAttribute('aria-valuenow')!==percentage)track.setAttribute('aria-valuenow',percentage);
    if(plan){
      const ratio=g.miniatureWidth/plan.width;
      strip.style.transform='translate3d('+g.left+'px,'+(plan.origin*ratio-g.offset)+'px,0) scale('+ratio+')';
    }
  }
  function camera(view) {
    if(!metrics||!plan||panel.hidden)return;
    const g=mapGeometry({...metrics,extent:Math.max(metrics.viewport,metrics.logicalHeight*view.scale),zoom:view.scale,top:view.top});
    place(g,true);return g;
  }
  function render() {
    frame=0;
    if(panel.hidden||document.hidden||!reader.document||!reader.rows?.length||workspace.cameraActive)return;
    const zoom=workspace.canvasScale;
    if(reader.interactiveZoom && plan){
      return camera({scale:zoom,top:viewport.scrollTop});
    }
    const panelWidth=track.clientWidth, height=track.clientHeight;
    const columns=reader.pageColumns, grid=reader.cleanGrid;
    const groupWidth=grid?reader.fitColumnWidth():reader.pages[0].layoutBox.width*columns;
    if(!panelWidth||!height||!groupWidth)return;
    const extent=viewport.scrollHeight,visible=viewport.clientHeight,top=viewport.scrollTop;
    // CSSOM rounds the two heights to integers; scrollTop snaps to a device pixel.
    const range=extent-visible, endTolerance=1+.5/(workspace.ratio()*devicePixelRatio);
    const atEnd=top>0 && range-top<=endTolerance;
    const rows=reader.rows,last=rows.at(-1),paperHeight=last.top+last.height;
    metrics={panelWidth,track:height,paperTrack:paperViewport.clientHeight,paperHeight, pageGroupWidth:groupWidth,canvasToPanel:workspace.ratio()/workspace.uiScale,
      dockedGroupWidth:grid?groupWidth:dockedViewportWidth()*(reader.sideColumnRatio||.5),viewport:visible,logicalHeight:extent/zoom};
    const g=mapGeometry({...metrics,extent,zoom,top:atEnd?range:top});
    const first=Math.min(rows.length-1,firstMapRow(rows,g.offset/g.scale));
    const lastVisible=Math.min(rows.length-1,firstMapRow(rows,(g.offset+metrics.paperTrack-.01)/g.scale));
    if(Math.abs(g.offset-lastOffset)>.01)direction=Math.sign(g.offset-lastOffset);
    lastOffset=g.offset;
    const translation=reader.translation, translated=translation.mode==='overlay';
    const revision=translated?translation.revision:'';
    const clean=reader.cleanReading, cover=!grid&&columns===2&&reader.coverSingle;
    // Store the strip in miniature pixels. Docking rescales the reader's rows
    // but leaves their projected page positions and resident thumbnails intact.
    const layoutChanged=!plan||plan.width!==g.miniatureWidth||plan.columns!==columns||plan.cover!==cover||
      plan.gridWidth!==(grid?groupWidth:0);
    if(layoutChanged||renditionDirty||plan.revision!==revision||plan.clean!==clean||plan.noteIndex!==noteIndex||
      first!==plan.first||lastVisible!==plan.lastVisible||direction!==plan.direction){
      indexNotes();
      const ahead=clamp(lastVisible-first+1,2,8);
      const lo=Math.max(0,first-(direction<0?ahead:2)),hi=Math.min(rows.length-1,lastVisible+(direction>0?ahead:2));
      const rebase=layoutChanged||Math.abs(g.offset-plan.origin)>4*height;
      const origin=rebase?rows[lo].top*g.scale:plan.origin;
      const rasterWidth=clamp(Math.ceil(g.miniatureWidth/columns*Math.min(2,devicePixelRatio)/16)*16,16,320);
      plan={origin,width:g.miniatureWidth,columns,cover,gridWidth:grid?groupWidth:0,revision,clean,noteIndex,first,lastVisible,direction};
      renditionDirty=false;
      const wanted=new Set();
      cache.visiblePages.clear();
      for(let j=lo;j<=hi;j++){
        const onScreen=j>=first&&j<=lastVisible;
        for(const original of rows[j].pages){
          const page=translated?translation.pages[original.index]:original;
          if(!page)continue;
          const box=original.layoutBox;
          const px=onScreen?rasterWidth:Math.min(rasterWidth,96);
          const key=thumbnailKey(reader.document,page,px);
          wanted.add(page.index);
          if(onScreen)cache.visiblePages.add(page.index);
          let slot=slots.get(page.index);
          if(!slot){
            const el=document.createElement('div');el.className='minimap-paper';el.dataset.pageIndex=String(page.index);
            slot={el};slots.set(page.index,slot);strip.append(el);
          }
          if(slot.key!==key || (onScreen&&slot.priority!==0))slot.retryAt=0;
          if(slot.page!==page || slot.el.dataset.rendition!==(page.revision||'source'))slot.el.dataset.rendition=page.revision||'source';
          const old=slot.thumbnail;
          if(!old || old.image.parentNode!==slot.el || old.revision!==page.revision || old.refined!==!!page.refined || old.width<px)
            display(slot,cache.best(reader.document,page,px));
          const notes=noteIndex.get(page.index);
          if(slot.page!==page||slot.notes!==notes||slot.clean!==clean){
            slot.el.querySelector('svg')?.remove();
            const marks=!clean&&pageMarks(page,notes);
            if(marks)slot.el.append(marks);
          }
          if(rebase||!slot.page){
            Object.assign(slot.el.style,{left:box.left*g.scale+'px',top:(box.top*g.scale-origin)+'px',
              width:box.width*g.scale+'px',height:box.height*g.scale+'px'});
          }
          const aheadOfView=direction>0?j>lastVisible:j<first;
          Object.assign(slot,{key,width:px,page,notes,clean,priority:onScreen?0:aheadOfView?1:2,
            distance:Math.abs(j-(first+lastVisible)/2)});
        }
      }
      for(const [index,slot] of slots)if(!wanted.has(index)){
        slot.el.remove();slot.thumbnail?.image.remove();slots.delete(index);
      }
      if(loading){
        const {slot,revision,refined}=loading;
        if(slots.get(slot.page.index)!==slot||slot.page.revision!==revision||!!slot.page.refined!==refined)loading.controller.abort();
      }
    }
    place(g);requestNext();return g;
  }
  function schedule() {
    if(!frame&&!panel.hidden&&!workspace.cameraActive)frame=requestAnimationFrame(render);
  }
  cache.onVisibleEviction=schedule;
  viewport.addEventListener('scroll',schedule,{passive:true});
  new ResizeObserver(schedule).observe(track);
  document.addEventListener('visibilitychange',()=>{if(document.hidden)suspend();else schedule();});
  return {schedule,camera,reset,suspend,
    geometry(){if(frame)cancelAnimationFrame(frame);return render();},
    changeNotes(pages=null){
      if(noteIndex&&pages!==null){indexNotes(new Set(pages));renditionDirty=true;}
      else noteIndex=null;
      schedule();
    },
    changeRendition(){renditionDirty=true;schedule();},
    centerTarget(g,y){return clamp((g.offset+y)/g.factor-viewport.clientHeight/2,0,g.range);}};
}
