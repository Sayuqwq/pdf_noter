import {readingPointer,readingBounds,toScreen} from './view-rotation.js';
import {axisGesture} from './object-movement.js';
import {uiText} from './ui-language.js';
import {boardDragDelta,boardEnvelope,boardNudgeDelta,boardTransform} from './board-geometry.js';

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

export function installBoardSelection({workspace,reader,dragAxis=axisGesture,enabled,records,currentControl,clearSingle,startMove,ensureRange}) {
  const {sheet,viewport}=workspace;
  const layer=document.createElement('div'), frame=document.createElement('div'), label=document.createElement('span');
  layer.className='board-selection-layer'; frame.className='board-selection-box'; label.className='board-selection-count';
  const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
  svg.setAttribute('aria-hidden','true');
  svg.append(document.createElementNS(svg.namespaceURI,'rect'));
  frame.hidden=true;frame.append(svg,label);layer.append(frame);workspace.notesLayer.append(layer);
  let members=new Map(), tinted=members;
  const toolbar=document.querySelector('#board-align-toolbar');
  toolbar.addEventListener('mousedown',e=>{if(e.button===0)e.preventDefault();});
  toolbar.addEventListener('click',e=>{
    const button=e.target.closest('button[data-align]');
    if(!button||button.disabled||!enabled()||gesture||moving||members.size<2)return;
    startMove([...members.values()]).align(button.dataset.align);
    refresh();workspace.viewport.focus({preventScroll:true});
  });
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
      event.shiftKey&&event.altKey&&sheet.contains(hover.target)&&enabled()&&
      !!reader.notesHit(readingPointer(hover).clientX,readingPointer(hover).clientY));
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
    return {node,note,part,side:reader.readingMode==='double'&&reader.pages[page]?.side===0};
  }
  function display(box,mode,origin=readingBounds(sheet)) {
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
    if(gesture?.kind==='select')gesture.candidates=null;
    if(!members.size||gesture||moving)return;
    const notes=records(), boxes=[];
    for(const [node,member] of members){
      if(!node.isConnected||notes.get(member.note.id)!==member.note){
        reset();return;
      }
      boxes.push(readingBounds(node));
    }
    display(boardEnvelope(boxes),'group');
  }
  function tint(next){
    for(const node of tinted.keys())if(!next.has(node))node.classList.remove('board-selected');
    for(const node of next.keys())if(!tinted.has(node))node.classList.add('board-selected');
    tinted=next;
  }
  function showGroup(){
    updateCount();
    toolbar.hidden=members.size<2;
    toolbar.querySelector('[data-align=origins]').disabled=members.size<3;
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
    const {bounds:origin,transform:before}=tx;
    let dx=0,dy=0;
    function boxAt(now){
      const factor=now.scale/before.scale;
      return {left:now.left+(origin.left-before.left+dx)*factor,right:now.left+(origin.right-before.left+dx)*factor,
        top:now.top+(origin.top-before.top+dy)*factor,bottom:now.top+(origin.bottom-before.top+dy)*factor};
    }
    const op={
      bounds:origin,limits:tx.limits,
      move(x,y,now=boardTransform(workspace)){
        const d=tx.preview(x,y);dx=d.x;dy=d.y;
        display(boxAt(now),'group',now);
      },
      step(x,y){
        const now=boardTransform(workspace),d=boardNudgeDelta(boxAt(now),view(),x,y,now.scale);
        if(d.x||d.y)op.move(dx+d.x*before.scale/now.scale,dy+d.y*before.scale/now.scale,now);
      },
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
      const rect=readingBounds(node);
      if(rect.width&&rect.height)candidates.push({item,rect:sheetRect(rect,transform)});
    }
    return candidates;
  }
  function paint(finishing=false){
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
    const down=toScreen(x-g.anchorX,y-g.anchorY).y>=0, match=down?contains:intersects;
    if(finishing===true)ensureRange?.(box,transform);
    g.candidates??=candidates(g,transform);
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
    if(g.toggle)g.dragged ||= Math.hypot(readingPointer(event).clientX-g.startX,readingPointer(event).clientY-g.startY)>3;
    if(g.axis)event=g.axis.point(event);
    g.lock=event.axis;
    g.x=readingPointer(event).clientX;g.y=readingPointer(event).clientY;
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
    if(commit)paint(true);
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
    if(toolbar.contains(e.target)||e.target.closest('#snap-toggle'))return;
    if(!viewport.contains(e.target)||e.target.closest('.card-meta-float')){if(members.size)reset();return;}
    if(!enabled()||!at(view(),readingPointer(e).clientX,readingPointer(e).clientY))return;
    const node=e.target.closest(controlSelector);
    const hit=reader.notesHit(readingPointer(e).clientX,readingPointer(e).clientY);
    const toggle=e.shiftKey&&node&&hit?identify(node,records()):null;
    const inGroup=!e.shiftKey&&members.size&&at(readingBounds(frame),readingPointer(e).clientX,readingPointer(e).clientY);
    const move=toggle||inGroup;
    if(!move&&(node||!hit||e.target.closest('button,a,input,textarea,select,[contenteditable],#annotation-composer'))){
      if(members.size)reset();
      return;
    }
    gesture={kind:move?'move':'select',toggle,id:e.pointerId,startX:readingPointer(e).clientX,startY:readingPointer(e).clientY,x:readingPointer(e).clientX,y:readingPointer(e).clientY,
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
        anchorX:sheetX(readingPointer(e).clientX,g.before),anchorY:sheetY(readingPointer(e).clientY,g.before)});
    }else{
      if(toggle&&!members.has(node)){
        const tx=startMove([toggle]);
        if(tx)g.move={move:tx.preview,finish:tx.finish,bounds:tx.bounds,limits:tx.limits};
      }else g.move=movement();
      const nodes=toggle&&!members.has(node)?[node]:[...members.keys()];
      g.axis=dragAxis(e,p=>{
        g.x=readingPointer(p).clientX;g.y=readingPointer(p).clientY;g.lock=p.axis;if(!frameId)frameId=requestAnimationFrame(paint);
      },nodes,'board',g.move?.bounds,g.move?.limits);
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
    else if(members.size&&e.target.closest('#shell-toolbar')&&!e.target.closest('#snap-toggle'))reset();
  },true);
  window.addEventListener('blur',()=>{hover=null;minus.hidden=true;finishPointer(false);});
  document.documentElement.addEventListener('pointerleave',()=>{hover=null;minus.hidden=true;});
  viewport.addEventListener('scroll',()=>{
    if(members.size&&!gesture&&!moving)placeCount(readingBounds(frame));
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
