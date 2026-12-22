import {cardPageIndex} from './annotation-links.js';
import {cardDisplayScale} from './card-dom.js';
import {readingBounds} from './view-rotation.js';

// The model is complete throughout a switch. Only construction of its board
// controls is deferred. Tiny documents can be laid out in one normal pass.
export const DEFER_ANNOTATIONS_AT=32;
const cacheTabs=3, cacheCards=96, cacheElements=4096, cacheRects=512;
export const highlightGeometryKey=note=>(note.style||'light')+':'+JSON.stringify(note.rects||[]);

export class TabAnnotationCache {
  tabs=new Map();
  keep(session,cards,visible,reader) {
    if(session.closing){this.forget(session);return;}
    const saved=new Map(),marks=new Map();
    let remaining=cacheElements;
    for(const id of visible){
      const card=cards.get(id);
      if(!card||card.querySelector('img,canvas,iframe,.leafnote-flowchart:not([data-flowchart-state="ready"])'))continue;
      const cost=card.getElementsByTagName('*').length;
      if(cost>remaining)continue;
      remaining-=cost;
      saved.set(id,card);
      if(saved.size>=cacheCards||remaining<12)break;
    }
    // Only normalized geometry from a few active pages. Never retain words,
    // PDF page surfaces or their decoded tiles through the annotation cache.
    let room=cacheRects;
    if(session.notes.length>=DEFER_ANNOTATIONS_AT)for(const index of reader.activePages){
      const page=reader.pages[index];
      if(!page?.highlightGeometry?.size)continue;
      for(const [id,shape] of page.highlightGeometry){
        const cost=Math.max(1,shape.rects.length,shape.source.length);
        if(cost>room)continue;
        room-=cost;
        marks.set(id,{index,shape});
        if(!room)break;
      }
      if(!room)break;
    }
    if(!saved.size&&!marks.size)return;
    this.tabs.delete(session);
    this.tabs.set(session,{cards:saved,marks});
    while(this.tabs.size>cacheTabs)this.tabs.delete(this.tabs.keys().next().value);
  }
  restoreMarks(session,reader){
    const cached=this.tabs.get(session);
    if(!cached?.marks.size)return;
    for(const note of session.notes){
      const entry=cached.marks.get(note.id);
      if(!entry||entry.index!==note.pageIndex||note.type!=='highlight')continue;
      const {shape}=entry,page=reader.pages[entry.index];
      if(!page?.pendingMarks||!page.highlightGeometry||shape.source!==note.rects||shape.key!==highlightGeometryKey(note))continue;
      // The first native word layer belongs to this same open document.
      // paintSourceAnnotations also checks the full current rectangle key.
      page.highlightGeometry.set(note.id,{...shape,textVersion:(page.textVersion||0)+1});
    }
    cached.marks.clear();
    if(!cached.cards.size)this.tabs.delete(session);
  }
  take(session,id){
    const saved=this.tabs.get(session)?.cards;
    if(!saved)return;
    const card=saved.get(id);
    saved.delete(id);
    if(!saved.size)this.tabs.delete(session);
    return card;
  }
  forget(session){this.tabs.delete(session);}
}

// Use board positions, including captions dragged away from their source and
// images extending beyond a page. No per-note DOM reads to plan a batch.
function distance(reader,note,top,bottom){
  function gap(y,h){return Math.max(0,top-y-h,y-bottom);}
  const i=cardPageIndex(note),page=reader.pages[i],s=page.scale;
  const y=page.layoutBox.top+(note.position?.y??(note.rects?.[0]?.[1]||.1)*page.geometry.height)*s;
  const height=(note.cardSize?.height??140)*s*(note.type==='link'?1:cardDisplayScale(note));
  const d=gap(y,height);
  if(note.type!=='image')return d;
  const r=note.rects[0],box=reader.pages[note.pageIndex].layoutBox;
  return Math.min(d,gap(box.top+r[1]*box.height,box.height*r[3]));
}

export function createTabAnnotations({reader,workspace,active,prepare,layout,busy}){
  let job=null;
  function cancel(){
    if(!job)return;
    cancelAnimationFrame(job.frame);
    cancelIdleCallback(job.idle);
    clearTimeout(job.timer);
    job=null;
  }
  function start(session,mounted){
    cancel();
    if(session.notes.length<DEFER_ANNOTATIONS_AT)return;
    const pending=new Map(),order=new Map();
    for(const [index,note] of session.notes.entries()){
      order.set(note.id,index);
      if((note.type==='image'||note.type==='link'||note.comment||note.commentHtml||note.commentSource)&&!mounted(note)){
        pending.set(note.id,note);
      }
    }
    if(!pending.size)return;
    const task=job={session,pending,order,frame:0,idle:0,timer:0,started:performance.now(),limit:12};
    // A callback registered in the activation task itself would run before
    // Chromium presents the restored PDF. Yield through that frame first.
    task.frame=requestAnimationFrame(()=>{
      if(job===task)task.timer=setTimeout(()=>pump(task),0);
    });
  }
  function schedule(task,background){
    task.frame=requestAnimationFrame(()=>{
      if(job!==task)return;
      if(background)task.idle=requestIdleCallback(()=>pump(task),{timeout:100});
      else pump(task);
    });
  }
  function rank(task){
    const {viewport,canvasScale:z}=workspace;
    const y=viewport.scrollTop,height=viewport.clientHeight;
    if(task.queue&&Math.abs(task.y-y)<Math.max(1,height/4)&&task.z===z&&task.height===height&&task.rev===reader.layoutRevision)return;
    const bounds=readingBounds(viewport),unit=workspace.ratio()*z;
    const top=(bounds.top-readingBounds(reader.stage).top)/unit,bottom=top+bounds.height/unit;
    const queue=Array.from(task.pending.values(),note=>({note,d:distance(reader,note,top,bottom)}));
    queue.sort((a,b)=>a.d-b.d);
    Object.assign(task,{queue,y,height,z,rev:reader.layoutRevision,index:0,margin:(bottom-top)*.65});
  }
  function pump(task){
    if(job!==task)return;
    if(task.session!==active()||reader.cleanReading||!task.pending.size){cancel();return;}
    const elapsed=performance.now()-task.started;
    if(busy()||elapsed<120&&!reader.stage.querySelector('.tab-preview,.pdf-tile')){
      schedule(task,false);return;
    }
    // Don't spend a frame laying out cards that are already flying past.
    // A jump only yields until the next stable sample. Direct picks bypass it.
    const {scrollTop,clientHeight}=workspace.viewport;
    const travel=Math.abs(scrollTop-(task.lastTop??scrollTop));
    task.lastTop=scrollTop;
    if(travel>clientHeight/8){schedule(task,false);return;}
    rank(task);
    const {queue,pending}=task;
    while(queue[task.index]&&!pending.has(queue[task.index].note.id))task.index++;
    if(task.index===queue.length){cancel();return;}
    const far=queue[task.index].d>task.margin;
    if(far&&(elapsed<160||reader.scrollIdle||reader.fastPan)){
      schedule(task,true);return;
    }
    const start=performance.now(),batch=[];
    let individual=0;
    // Cap creation time separately: a table can be far more expensive than
    // the plain captions in the last chunk. Use one layout read/write pass.
    while(task.index<queue.length&&batch.length<task.limit){
      const {note,d}=queue[task.index];
      if(!far&&d>task.margin)break;
      task.index++;
      if(!pending.delete(note.id)||!live(task,note))continue;
      prepare(note);batch.push(note);
      if((!note.cardSize||note.type==='image'||note.type==='link')&&++individual>=3)break;
      if(performance.now()-start>=4)break;
    }
    if(batch.length){
      layout(batch);
      const cost=performance.now()-start;
      // Every batch pays a fixed layout cost. Shrinking to one stored card
      // per frame would keep remeasuring the same board hundreds of times.
      task.limit=Math.max(8,Math.min(24,Math.round(batch.length*6/Math.max(2,cost))));
    }
    if(job!==task)return;
    if(!pending.size){cancel();return;}
    schedule(task,queue[task.index]?.d>task.margin);
  }
  // Most batches still address the original array. Check the indexed
  // identity first. Undo, AI edits and deletions can replace or reorder it.
  function live(task,note){
    const notes=task.session.notes;
    return notes[task.order.get(note.id)]===note||notes.includes(note);
  }
  // Explicit user actions can address a caption or link on an unpainted
  // page. Take only those controls out of the queue before measuring them.
  function ensure(id){
    const note=job?.pending.get(id);
    if(!note)return;
    job.pending.delete(id);
    if(live(job,note)){prepare(note);layout([note]);}
  }
  // A marquee can cross several pages while scrolling. Resolve its vertical
  // span when the mouse is released, then use the actual DOM boxes for hits.
  function ensureRange(box,transform){
    if(!job)return;
    const origin=(readingBounds(reader.stage).top-transform.top)/transform.scale;
    const top=box.top-origin,bottom=box.bottom-origin;
    const batch=[];
    for(const note of job.pending.values()){
      if(distance(reader,note,top,bottom)>0)continue;
      job.pending.delete(note.id);
      if(live(job,note))batch.push(note);
    }
    if(batch.length){batch.forEach(prepare);layout(batch);}
  }
  function pending(note){return job?.pending.get(note.id)===note;}
  // Keep the same stacking order as a synchronous render, even when a far
  // control is requested early by navigation.
  function insert(layer,node,note){
    const order=job?.order,index=order?.get(note.id);
    if(index===undefined){layer.append(node);return;}
    const children=layer.children;
    let lo=0,hi=children.length;
    while(lo<hi){
      const mid=(lo+hi)>>1,el=children[mid];
      if((order.get(el.dataset.noteId||el.dataset.id)??Infinity)<index)lo=mid+1;
      else hi=mid;
    }
    layer.insertBefore(node,children[lo]||null);
  }
  return {start,cancel,ensure,ensureRange,pending,insert,get loading(){return !!job;}};
}
