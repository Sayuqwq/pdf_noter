import {axisGesture} from './object-movement.js';
import {uiText} from './ui-language.js';
import {boardDragDelta,boardTransform} from './board-geometry.js';

// Store marquee geometry on the sheet so scroll and zoom move the paper
// underneath the pointer without changing the start point or rescanning cards.
const controlSelector = '.note-card,.position-link,.image-object';
const clamp = (v, lo, hi) => Math.max(lo, Math.min(v, hi));
const contains = (outer, inner) => inner.left >= outer.left && inner.top >= outer.top &&
  inner.right <= outer.right && inner.bottom <= outer.bottom;
const intersects = (a,b) => a.left <= b.right && a.right >= b.left && a.top <= b.bottom && a.bottom >= b.top;
const at = (box,x,y) => box && x >= box.left && x <= box.right && y >= box.top && y <= box.bottom;
const sheetX=(x,view)=>(x-view.left)/view.scale;
const sheetY=(y,view)=>(y-view.top)/view.scale;
function sheetRect(rect,view){
  return {left:sheetX(rect.left,view),right:sheetX(rect.right,view),
    top:sheetY(rect.top,view),bottom:sheetY(rect.bottom,view)};
}

export function installBoardSelection({workspace,reader,enabled,records,currentControl,clearSingle,startMove}) {
  const {sheet,viewport}=workspace;
  const layer=document.createElement('div'), frame=document.createElement('div'), label=document.createElement('span');
  layer.className='board-selection-layer'; frame.className='board-selection-box'; label.className='board-selection-count';
  const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
  svg.setAttribute('aria-hidden','true');
  svg.append(document.createElementNS(svg.namespaceURI,'rect'));
  frame.hidden=true;frame.append(svg,label);layer.append(frame);sheet.append(layer);
  let members=new Map(), tinted=members;
  function updateCount(){label.textContent=uiText('已选 {0} 个',members.size);}
  document.addEventListener('pdf-noter-language',updateCount);
  let gesture=null, moving=null, frameId=0, suppressClick=false;
  const minus=document.createElement('span');
  minus.className='board-subtract-indicator';minus.hidden=true;minus.textContent='−';
  minus.setAttribute('aria-hidden','true');document.documentElement.append(minus);
  let hover=null;
  function showMinus(event, pointer){
    if(pointer)hover=event;
    const show=!!hover && (gesture?.kind==='select'?gesture.subtract:
      event.shiftKey&&event.altKey&&viewport.contains(hover.target)&&enabled()&&
      !!reader.notesHit(hover.clientX,hover.clientY));
    if(minus.hidden===show)minus.hidden=!show;
    if(show)minus.style.transform='translate('+(hover.clientX+10)+'px,'+(hover.clientY-11)+'px)';
  }
  const scale=()=>workspace.canvasScale*workspace.ratio();
  const view=()=>reader.getViewportRect(viewport);
  function identify(node,notes){
    if(!node)return null;
    const note=notes.get(node.dataset.noteId||node.dataset.id);
    if(!note)return null;
    const part=node.matches('.note-card')?'card':node.matches('.position-link')?'link':'image';
    if(part==='image'&&note.surface!=='notes')return null;
    const page=part==='card'?note.cardPageIndex??note.pageIndex:note.pageIndex;
    return {node,note,part,page,side:reader.readingMode==='double'&&reader.pages[page]?.side===0};
  }
  function display(box,mode,origin=sheet.getBoundingClientRect()) {
    const s=scale();
    Object.assign(frame.style,{left:(box.left-origin.left)/s+'px',top:(box.top-origin.top)/s+'px',
      width:(box.right-box.left)+'px',height:(box.bottom-box.top)+'px',transform:'scale('+1/s+')'});
    frame.hidden=false;frame.dataset.mode=mode;
    if(mode==='group')placeCount(box);
  }
  function placeCount(box){
    const v=view();
    const above=box.bottom+19>v.bottom;
    label.style.top=(above?Math.max(v.top+2,box.top-18)-box.top:box.bottom-box.top+2)+'px';
    label.style.right=Math.max(0,box.right-v.right+2)+'px';
    label.hidden=!intersects(box,v);
  }
  function refresh(){
    if(!members.size||gesture||moving)return;
    const notes=records(), box={left:Infinity,top:Infinity,right:-Infinity,bottom:-Infinity};
    for(const [node,member] of members){
      if(!node.isConnected||notes.get(member.note.id)!==member.note){
        reset();return;
      }
      const r=node.getBoundingClientRect();
      box.left=Math.min(box.left,r.left);box.top=Math.min(box.top,r.top);
      box.right=Math.max(box.right,r.right);box.bottom=Math.max(box.bottom,r.bottom);
    }
    display(box,'group');
  }
  function tint(next){
    for(const node of tinted.keys())if(!next.has(node))node.classList.remove('board-selected');
    for(const node of next.keys())if(!tinted.has(node))node.classList.add('board-selected');
    tinted=next;
  }
  function showGroup(){
    updateCount();
    if(members.size)refresh();else frame.hidden=true;
  }
  function choose(next){
    members=next;tint(next);showGroup();
  }
  function reset(){
    minus.hidden=true;
    if(gesture)finishPointer(false);
    if(moving)moving.finish(true);
    choose(new Map());
  }
  function movement(){
    if(!members.size||moving||gesture?.kind==='select')return null;
    const tx=startMove([...members.values()]);
    if(!tx){reset();return null;}
    const origin=frame.getBoundingClientRect(),before=boardTransform(workspace),s=before.scale;
    let dx=0,dy=0;
    const op={
      move(x,y){
        const d=tx.preview(x,y);dx=d.x;dy=d.y;
        const now=boardTransform(workspace),factor=now.scale/s;
        display({left:now.left+(origin.left-before.left+dx)*factor,right:now.left+(origin.right-before.left+dx)*factor,
          top:now.top+(origin.top-before.top+dy)*factor,bottom:now.top+(origin.bottom-before.top+dy)*factor},'group',now);
      },
      step(x,y){op.move(dx+x,dy+y);},
      finish(cancel){
        if(moving!==op)return;
        moving=null;frame.style.translate='';tx.finish(cancel);refresh();
      }
    };
    moving=op;return op;
  }
  function candidates(g,transform){
    const notes=records(), candidates=[];
    for(const node of sheet.querySelectorAll(controlSelector)){
      if(node.hidden)continue;
      const item=identify(node,notes);
      if(!item||item.side!==g.side)continue;
      const rect=node.getBoundingClientRect();
      if(rect.width&&rect.height)candidates.push({item,rect:sheetRect(rect,transform)});
    }
    return candidates;
  }
  function paint(){
    frameId=0;
    const g=gesture;if(!g)return;
    if(g.kind==='move'){
      if(!g.dragged)return;
      const delta=boardDragDelta(g.start,{clientX:g.x,clientY:g.y,axis:g.lock},g.before,boardTransform(workspace));
      g.move?.move(delta.x*g.before.scale,delta.y*g.before.scale);return;
    }
    const transform=boardTransform(workspace),v=view();
    const x=clamp(sheetX(clamp(g.x,v.left,v.right),transform),g.lane.left,g.lane.right);
    const y=clamp(sheetY(clamp(g.y,v.top,v.bottom),transform),g.lane.top,g.lane.bottom);
    g.dragged ||= Math.hypot(x-g.anchorX,y-g.anchorY)*g.before.scale>3;
    if(!g.dragged)return;
    const box={left:Math.min(x,g.anchorX),top:Math.min(y,g.anchorY),right:Math.max(x,g.anchorX),bottom:Math.max(y,g.anchorY)};
    g.candidates??=candidates(g,transform);
    const down=y>=g.anchorY, match=down?contains:intersects;
    const keep=g.additive&&(g.subtract||g.baseSide===g.side);
    const next=keep?new Map(g.base):new Map();
    for(const {item,rect} of g.candidates){
      if(!match(box,rect))continue;
      if(g.subtract)next.delete(item.node);else next.set(item.node,item);
    }
    display({left:transform.left+box.left*transform.scale,right:transform.left+box.right*transform.scale,
      top:transform.top+box.top*transform.scale,bottom:transform.top+box.bottom*transform.scale},down?'window':'crossing',transform);
    tint(next);
  }
  function point(event){
    const g=gesture;
    if(g.toggle)g.dragged ||= Math.hypot(event.clientX-g.startX,event.clientY-g.startY)>3;
    if(g.axis)event=g.axis.point(event);
    g.lock=event.axis;
    g.x=event.clientX;g.y=event.clientY;
    if(g.kind==='move')g.dragged ||= Math.hypot(g.x-g.startX,g.y-g.startY)>3;
  }
  function toggleItem(item){
    const next=new Map(members);
    if(!next.size){
      const previous=identify(currentControl(),records());
      if(!clearSingle())return;
      if(previous)next.set(previous.node,previous);
    }
    if(next.values().next().value?.side!==item.side)next.clear();
    if(next.has(item.node))next.delete(item.node);else next.set(item.node,item);
    choose(next);
  }
  function finishPointer(commit,release){
    const g=gesture;if(!g)return;
    cancelAnimationFrame(frameId);frameId=0;
    if(commit)paint();
    gesture=null;
    g.untrack?.();
    g.axis?.close();
    if(viewport.hasPointerCapture(g.id))viewport.releasePointerCapture(g.id);
    if(g.kind==='move'){
      g.move?.finish(!commit);
      if(commit&&!g.dragged){
        if(!g.toggle)clearSingle();
        else if(release && document.elementFromPoint(release.clientX,release.clientY)?.closest(controlSelector)===g.toggle.node)
          toggleItem(g.toggle);
      }
    }else{
      if(!commit||(!g.dragged&&g.additive)){choose(members);return;}
      const next=g.dragged?tinted:new Map();
      if((!members.size||!g.dragged)&&!clearSingle({preservePan:true})){choose(members);return;}
      choose(next);
    }
  }
  const stop=e=>{e.preventDefault();e.stopImmediatePropagation();};
  function down(e){
    suppressClick=false;
    if(e.button!==0||!e.isPrimary||e.pointerType==='touch')return;
    if(!viewport.contains(e.target)){if(members.size)reset();return;}
    if(!enabled()||!at(view(),e.clientX,e.clientY))return;
    const node=e.target.closest(controlSelector);
    const hit=reader.notesHit(e.clientX,e.clientY);
    const toggle=e.shiftKey&&node&&hit?identify(node,records()):null;
    const inGroup=!e.shiftKey&&members.size&&at(frame.getBoundingClientRect(),e.clientX,e.clientY);
    const move=toggle||inGroup;
    if(!move&&(node||!hit||e.target.closest('button,a,input,textarea,select,[contenteditable],#annotation-composer'))){
      if(members.size)reset();
      return;
    }
    gesture={kind:move?'move':'select',toggle,id:e.pointerId,startX:e.clientX,startY:e.clientY,x:e.clientX,y:e.clientY,
      side:hit?.mirror,start:e,before:boardTransform(workspace)};
    const g=gesture;
    if(!move){
      let base=members;
      const control=e.shiftKey&&!base.size&&currentControl();
      if(control){
        const prior=identify(control,records());
        if(prior)base=new Map([[prior.node,prior]]);
      }
      Object.assign(g,{base,baseSide:base.values().next().value?.side,additive:e.shiftKey,
        subtract:e.shiftKey&&e.altKey,lane:sheetRect(reader.getNotesClientRect(hit.pageIndex),g.before),
        anchorX:sheetX(e.clientX,g.before),anchorY:sheetY(e.clientY,g.before)});
    }else{
      if(toggle&&!members.has(node)){
        const tx=startMove([toggle]);
        if(tx)g.move={move:tx.preview,finish:tx.finish};
      }else g.move=movement();
      g.axis=axisGesture(e,p=>{
        g.x=p.clientX;g.y=p.clientY;g.lock=p.axis;if(!frameId)frameId=requestAnimationFrame(paint);
      });
    }
    g.untrack=workspace.trackObjectDrag(e,p=>{
      point(p);
      if(move){
        const d=boardDragDelta(e,p,g.before,boardTransform(workspace));
        g.dragged ||= Math.hypot(d.x,d.y)*g.before.scale>3;
      }
      if(!frameId)frameId=requestAnimationFrame(paint);
    },p=>{point(p);finishPointer(true,p);});
    viewport.focus({preventScroll:true});viewport.setPointerCapture(e.pointerId);suppressClick=true;stop(e);
    showMinus(e,true);
  }
  window.addEventListener('pointerdown',down,true);
  function modifier(e){
    const g=gesture;if(g?.kind!=='select'){if(e.key==='Alt'||e.key==='Shift')showMinus(e,false);return;}
    if(e.key==='Escape'&&e.type==='keydown'){finishPointer(false);stop(e);return;}
    if(!g.additive||e.key!=='Alt')return;
    g.subtract=e.getModifierState('Alt');
    showMinus(e,false);
    if(g.dragged&&!frameId)frameId=requestAnimationFrame(paint);
    if(e.type==='keydown')stop(e);
    else e.preventDefault(); // Let other Alt consumers release an already held key.
  }
  window.addEventListener('keydown',modifier,true);
  window.addEventListener('keyup',modifier,true);
  window.addEventListener('pointermove',e=>{
    if(e.pointerType==='mouse')showMinus(e,true);
    if(gesture?.id!==e.pointerId)return;
    point(e);if(!frameId)frameId=requestAnimationFrame(paint);stop(e);
  },true);
  window.addEventListener('pointerup',e=>{
    if(gesture?.id!==e.pointerId||e.button!==0)return;
    point(e);finishPointer(true,e);stop(e);
  },true);
  for(const type of ['pointercancel','lostpointercapture'])viewport.addEventListener(type,e=>{
    if(gesture?.id===e.pointerId)finishPointer(false);
  });
  for(const type of ['click','dblclick'])window.addEventListener(type,e=>{
    if(suppressClick&&e.detail&&e.button===0)stop(e);
    else if(members.size&&e.target.closest('#shell-toolbar'))reset();
  },true);
  window.addEventListener('blur',()=>{hover=null;minus.hidden=true;finishPointer(false);});
  document.documentElement.addEventListener('pointerleave',()=>{hover=null;minus.hidden=true;});
  viewport.addEventListener('scroll',()=>{
    if(members.size&&!gesture&&!moving)placeCount(frame.getBoundingClientRect());
  },{passive:true});
  function selectNodes(nodes){
    const notes=records(), next=new Map();
    for(const node of nodes){
      const member=identify(node,notes);
      if(member)next.set(node,member);
    }
    choose(next);
  }
  return {reset,refresh,movement,selectNodes,get members(){return [...members.values()];},get active(){return members.size>0;},get busy(){return !!(gesture||moving);},
    get movingIds(){return moving?[...members.values()].map(item=>item.note.id):[];}};
}
