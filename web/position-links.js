import {isObjectTarget,objectTargetLabel,indexObjectTargets,resolveObjectTarget} from './object-targets.js';
import {axisGesture} from './object-movement.js';
import {boardDragDelta,boardDragPoint,boardTransform} from './board-geometry.js';
import {currentAiMembers} from './ai-versions.js';
import {captureTopAnchor,positionLinkTitle,linkCompactHeight,linkMinimumHeight,linkDisplayHeight,explicitLinkHeight,resizeLinkBox} from './link-position.js';
import {FIT_ALLOWANCE} from './card-autofit.js';
import {CARD_TEXT_SIZE} from './card-dom.js';

const glyph='<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m10 13 4-4M8 15l-1 1a4 4 0 0 1-6-6l4-4a4 4 0 0 1 6 0m2 3 1-1a4 4 0 0 1 6 6l-4 4a4 4 0 0 1-6 0"/></svg>';
function createLinkFace() {
  const node=document.createElement('div');
  node.className='position-link';
  node.innerHTML=`<span class="position-link-destination" aria-hidden="true">${glyph}<span class="position-link-page"></span></span><div class="position-link-lines"><span class="position-link-title"></span><span class="position-link-description"></span></div>`;
  return node;
}
const clamp=(n,a,b)=>Math.max(a,Math.min(b,n));
const excluded='.position-link,.note-card,.image-object,#annotation-composer,button,a,input,textarea,select,[contenteditable],.region-controls,.highlight-range-controls';

function setLinkLabel(node,note,outline,destination) {
    const object=isObjectTarget(note.target);
    const pageIndex=object?destination?.pageIndex:note.target.pageIndex;
    const page=pageIndex==null?'':pageIndex+1,label=object?(destination?.title||'对象链接'):positionLinkTitle(note.target,outline),description=note.description?.trim()||'';
    if(object!==node.classList.contains('object-link')){
      node.classList.toggle('object-link',object);
      node.querySelector('.position-link-destination svg').innerHTML=object?'<rect x="3" y="3" width="12" height="12" rx="2"/><path d="M9 18v3h12V9h-3m-2 4-5-5m0 4V8h4"/>':new DOMParser().parseFromString(glyph,'text/html').querySelector('svg').innerHTML;
    }
    node.querySelector('.position-link-page').textContent=String(page);
    node.querySelector('.position-link-title').textContent=label;
    const desc=node.querySelector('.position-link-description');desc.textContent=description;desc.hidden=!description;
    const pageLabel=page?`第 ${page} 页`:label;
    const accessibleLabel=(label===pageLabel?label:`${label} · ${pageLabel}`)+(description?'\n'+description:'');
    node.setAttribute('aria-label',accessibleLabel);
  }

export function measurePositionLink(note,host,outline,{fontSize,points},initial=false,fixedWidth,destination) {
    const probe=createLinkFace();
    setLinkLabel(probe,note,outline,destination);
    Object.assign(probe.style,{visibility:'hidden',width:'max-content',fontSize:`${fontSize}px`});
    host.append(probe);
    const naturalWidth=clamp(probe.offsetWidth+1,Math.min(56,points),points*(initial ? .4 : 1));
    const width=fixedWidth??Math.min(points,naturalWidth+(initial?0:FIT_ALLOWANCE));
    probe.style.width=width+'px';
    const description=probe.querySelector('.position-link-description');
    description.style.webkitLineClamp='unset';
    const multiLine=!description.hidden && description.offsetHeight>fontSize*1.25+1;
    // Compact heights are legacy sentinels. Preserve an explicitly measured multi-line size.
    const measuredHeight=multiLine ? probe.offsetHeight+.25 : linkMinimumHeight(note,fontSize);
    const height=initial ? (multiLine?measuredHeight:linkCompactHeight(note)) : explicitLinkHeight(note,measuredHeight+FIT_ALLOWANCE);
    probe.remove();
    return {width,height};
}

/** Dedicated pending input: browsing/selection changes must not cancel creation. */
export function createPositionLinks({workspace,reader,board,getSession,isBlocked,completeEdit,clearSelection,
  onSelect,onDelete,onCommit,onPreview,onNavigate,onReturn,captureView,getJumpPage,pickObject,trackObject,hidePicker,placementPage,onError,toast}) {
  const layer=document.createElement('div');layer.id='position-links';board.append(layer);
  const nodes=new Map();let pending=null,gesture=null,frame=0,edit=null;
  const dialog=document.createElement('dialog');dialog.id='link-description-dialog';
  dialog.innerHTML='<form method="dialog"><h2>链接说明</h2><label>可选说明<textarea maxlength="2000" rows="3" placeholder="留空不显示说明行"></textarea></label><div class="link-dialog-actions"><button value="cancel">取消</button><button value="save" class="primary">确定</button></div></form>';
  document.body.append(dialog);
  const input=dialog.querySelector('textarea');
  let descriptionComposing=false;
  input.addEventListener('compositionstart',()=>{descriptionComposing=true;});
  input.addEventListener('compositionend',()=>{descriptionComposing=false;});
  const live=note=>getSession().notes.includes(note);
  const unit=()=>workspace.ratio()*workspace.canvasScale;
  let targetIndex=null;
  function destination(note,lookup=targetIndex) {
    if(!isObjectTarget(note.target))return null;
    const resolved=lookup?lookup(note.target):resolveObjectTarget(getSession().notes,note.target);
    return objectTargetLabel(resolved,placementPage);
  }
  const title=(note,lookup)=>destination(note,lookup)?.title??positionLinkTitle(note.target,getSession().outline||[]);
  const updateLabel=(node,note)=>setLinkLabel(node,note,getSession().outline||[],destination(note));
  function geometry(note) {
    const page=reader.getPageClientRect(note.pageIndex),lane=reader.getNotesClientRect(note.pageIndex);
    const data=getSession().doc?.pages[note.pageIndex];
    if(!page||!lane||!data)return null;
    // Link boxes use PDF points; their labels share the reading card's display size.
    const fontSize=CARD_TEXT_SIZE/reader.getSinglePageScale(note.pageIndex);
    return {page,lane,points:lane.width/(page.width/data.width),screen:page.width/data.width,scale:reader.getPageScale(note.pageIndex),fontSize};
  }
  function autoSize(note,initial=false,fixedWidth) {
    const g=geometry(note);if(!g)return note.cardSize;
    return measurePositionLink(note,layer,getSession().outline||[],g,initial,fixedWidth,destination(note));
  }
  function blankAt(target,point) {
    if(!getSession().doc||isBlocked()||!target.closest('#canvas-sheet')||target.closest(`${excluded},.pdf-page`))return null;
    const hit=reader.notesHit(point.clientX,point.clientY);if(!hit)return null;
    const page=reader.getPageClientRect(hit.pageIndex),lane=reader.getNotesClientRect(hit.pageIndex);
    if(point.clientY<page.top||point.clientY>page.bottom)return null;
    const screen=page.width/getSession().doc.pages[hit.pageIndex].width;
    return {pageIndex:hit.pageIndex,position:{x:(point.clientX-lane.left)/screen,y:(point.clientY-page.top)/screen}};
  }
  function cancel() {
    if(pending?.object){pending.stopHover?.();hidePicker?.();}
    pending=null;delete workspace.viewport.dataset.linkCreation;
  }
  function pickTarget(session,operation) {
    if(pending||session!==getSession()||isBlocked()||!clearSelection())return false;
    cancelGesture();pending={session,...operation,view:captureView()};
    workspace.viewport.dataset.linkCreation=operation.object?'object':'true';
    if(operation.object)pending.stopHover=trackObject?.(operation.link?.id);
    workspace.viewport.focus({preventScroll:true});
    toast(operation.object?'双击目标标记、批注框、图片或链接 · Esc 取消':operation.link?'双击将视口顶部设为新目标 · Esc 取消重新定位':'双击确认视口顶部位置 · Esc 退出创建链接');
    return true;
  }
  function start(session,source,object=false) {
    return !!source&&pickTarget(session,{source:structuredClone(source),object});
  }
  function confirm(event) {
    if(!pending||pending.session!==getSession()||isBlocked()||workspace.cameraActive)return;
    if(pending.object) {
      const operation=pending;
      pickObject?.(event,target=>{
        if(operation!==pending||operation.session!==getSession())return;
        if(target)commitTarget(target);
      },operation.link?.id);
      return;
    }
    const el=event.target.closest('.pdf-page'),hit=el?{pageIndex:Number(el.dataset.pageIndex)}:reader.notesHit(event.clientX,event.clientY);
    if(!hit)return;
    // Reject missing spread cells, even when the continuous notes board spans them.
    const clicked=reader.getPageClientRect(hit.pageIndex);
    if(!clicked||event.clientY<clicked.top||event.clientY>clicked.bottom)return;
    const explicit=getJumpPage?.();
    const target=Number.isInteger(explicit)?{pageIndex:explicit}:captureTopAnchor({pages:reader.pages,viewport:workspace.viewport.getBoundingClientRect(),stage:reader.stage.getBoundingClientRect(),unit:unit(),
      side:reader.readingMode==='double'?reader.pages[hit.pageIndex].side:null});
    if(!target)return;
    const anchoredPage=reader.getPageClientRect(target.pageIndex);
    target.y=(workspace.viewport.getBoundingClientRect().top-anchoredPage.top)/anchoredPage.height;
    commitTarget(target);
  }
  function commitTarget(target){
    const operation=pending,now=new Date().toISOString();
    if(operation.link){
      const link=operation.link;
      cancel();
      if(!live(link))return;
      getSelection()?.removeAllRanges();
      if(JSON.stringify(link.target)!==JSON.stringify(target)){
        link.target=target;
        link.updatedAt=now;
        onCommit();
        render();
      }
      onReturn(operation.session,link,operation.view);
      return;
    }
    const note={id:crypto.randomUUID(),type:'link',...operation.source,target,description:'',createdAt:now,updatedAt:now};
    note.cardSize=autoSize(note,true);
    const g=geometry(note);note.position.x=clamp(note.position.x,0,g.points-note.cardSize.width);
    cancel();getSelection()?.removeAllRanges();operation.session.notes.push(note);onCommit();render();
    onReturn(operation.session,note,operation.view);
  }
  function inputEvent(event) {
    if(!pending)return;
    if(pending.session!==getSession()){cancel();return;}
    if(event.button!==0||!workspace.viewport.contains(event.target)||(!pending.object&&event.target.closest(excluded)))return;
    if(!event.target.closest('#canvas-sheet')||event.target.closest('#annotation-composer'))return;
    event.preventDefault();event.stopImmediatePropagation();
    if(event.type==='dblclick')try{confirm(event);}catch(error){cancel();onError(error);}
  }
  for(const type of ['pointerdown','pointerup','click','dblclick'])window.addEventListener(type,inputEvent,true);
  window.addEventListener('keydown',event=>{
    if(event.isComposing||event.keyCode===229||descriptionComposing)return;
    if(dialog.open&&dialog.contains(event.target)&&event.key==='Escape'){
      event.preventDefault();event.stopImmediatePropagation();saveDescription();return;
    }
    if(event.key==='Escape'&&pending){
      event.preventDefault();event.stopImmediatePropagation();
      toast(pending.link?'已取消重新定位':'已退出创建链接');cancel();return;
    }
    if(event.key==='Escape'&&gesture){event.preventDefault();event.stopImmediatePropagation();cancelGesture();return;}
    if(dialog.open&&(event.ctrlKey||event.metaKey)&&event.key.toLowerCase()==='s')saveDescription();
  },true);
  function select(note) {if(live(note))return onSelect(note.id);return false;}
  function editDescription(note) {
    if(pending||isBlocked()||!live(note)||!completeEdit())return;
    select(note);edit={session:getSession(),note};descriptionComposing=false;input.value=note.description||'';
    dialog.showModal();input.focus();
  }
  function saveDescription() {
    const current=edit;edit=null;
    if(current?.session===getSession()&&live(current.note)) {
      const note=current.note,value=input.value.trim();
      if(value!==note.description){const font=geometry(note).fontSize;
        const extra=linkDisplayHeight(note,font)-linkMinimumHeight(note,font);note.description=value;
        note.cardSize.height=extra>0?explicitLinkHeight(note,linkMinimumHeight(note,font)+extra):linkCompactHeight(note);
        note.updatedAt=new Date().toISOString();onCommit();render();}
    }
    if(dialog.open)dialog.close();
  }
  dialog.querySelector('form').addEventListener('submit',event=>{event.preventDefault();if(event.submitter?.value==='save')saveDescription();else dialog.close();});
  dialog.addEventListener('cancel',event=>{event.preventDefault();if(!descriptionComposing)saveDescription();});
  dialog.addEventListener('close',()=>{edit=null;descriptionComposing=false;});
  function fit(note,axis='both') {
    if(pending||isBlocked()||!live(note)||!completeEdit())return;
    cancelGesture();select(note);
    const size=autoSize(note,false,axis==='height'?note.cardSize.width:undefined);
    if(axis==='width')size.height=note.cardSize.height;
    const x=axis==='height'?note.position.x:clamp(note.position.x,0,geometry(note).points-size.width);
    if(size.width===note.cardSize.width&&size.height===note.cardSize.height&&x===note.position.x)return;
    note.cardSize=size;note.position.x=x;note.updatedAt=new Date().toISOString();onCommit();render();
  }
  function createNode(note) {
    const node=createLinkFace();node.dataset.noteId=note.id;node.tabIndex=0;node.role='link';
    for(const direction of ['n','ne','e','se','s','sw','w','nw']){
      const handle=document.createElement('span');handle.className=`link-resize-handle link-resize-${direction}`;handle.dataset.direction=direction;
      const label={se:'双击适应链接内容',w:'双击适应链接宽度',e:'双击适应链接宽度',n:'双击适应链接高度',s:'双击适应链接高度'};
      handle.setAttribute('aria-label',label[direction]||`调整链接大小 ${direction}`);
      node.append(handle);
    }
    node.addEventListener('pointerdown',event=>beginGesture(event,note,node));
    node.addEventListener('pointermove',event=>{if(!gesture){const part=pointerPart(event,note,node);node.style.cursor=part==='body'?'pointer':({n:'ns',s:'ns',e:'ew',w:'ew',ne:'nesw',sw:'nesw',nw:'nwse',se:'nwse'}[part]+'-resize');}});
    node.addEventListener('click',event=>{
      event.stopPropagation();const suppressed=node.dataset.suppressNextClick;delete node.dataset.suppressNextClick;
      if(suppressed){node.dataset.stationaryClicks='0';return;}
      const part=event.detail?(node.dataset.pointerPart||'body'):'body';
      node.dataset.stationaryClicks=String(event.detail===2&&node.dataset.clickPart===part?Number(node.dataset.stationaryClicks||0)+1:1);
      node.dataset.clickPart=part;
      if(part!=='body')return;
      if(live(note)&&!isBlocked())select(note);
    });
    node.addEventListener('dblclick',event=>{
      event.preventDefault();event.stopPropagation();
      if(Number(node.dataset.stationaryClicks||0)<2||!live(note)||isBlocked())return;
      node.dataset.stationaryClicks='0';
      const part=node.dataset.clickPart;
      if(part!=='body'){
        const axis={e:'width',w:'width',n:'height',s:'height',se:'both'}[part];
        if(axis)fit(note,axis);
        return;
      }
      onNavigate(note);
    });
    node.addEventListener('keydown',event=>{if(event.key==='Enter'||event.key===' '){event.preventDefault();if(!isBlocked())onNavigate(note);}});
    node.addEventListener('focus',()=>{if(!isBlocked()&&!workspace.cameraActive)select(note);});
    node.addEventListener('contextmenu',()=>select(note));
    layer.append(node);nodes.set(note.id,{node,note});return node;
  }
  function render() {
    if(pending?.link&&!live(pending.link))cancel();
    if(workspace.cameraActive&&!workspace.cameraPreparing)return bottom();
    const session=getSession(),ids=new Set(),boardRect=board.getBoundingClientRect(),u=unit();updateControls();
    const linkedFocus=session.notes.find(n=>n.id===session.selected)?.positionLinkId;
    const members=currentAiMembers(session.aiHistory);
    const links=session.notes.filter(n=>n.type==='link');
    targetIndex=links.some(n=>isObjectTarget(n.target))?indexObjectTargets(session.notes):null;
    try { for(const original of links) {
      ids.add(original.id);renderOne(original,boardRect,u,session,linkedFocus,members);
    }
    } finally {targetIndex=null;}
    for(const [id,entry]of nodes)if(!ids.has(id)){entry.node.remove();nodes.delete(id);}
    return bottom();
  }
  function renderOne(original,boardRect=board.getBoundingClientRect(),u=unit(),session=getSession(),linkedFocus=session.notes.find(n=>n.id===session.selected)?.positionLinkId,members=null,preview=null) {
      const note=preview||(gesture?.note===original?gesture.preview:original),g=geometry(note);if(!g)return;
      let entry=nodes.get(note.id);
      if(entry&&entry.note!==original){entry.node.remove();nodes.delete(note.id);entry=null;}
      const node=entry?.node||createNode(original),width=Math.min(g.points,note.cardSize.width),height=linkDisplayHeight(note,g.fontSize);
      const offset=clamp(note.position.x,0,g.points-width),left=g.lane.left+offset*g.screen;
      Object.assign(node.style,{left:`${(left-boardRect.left)/u}px`,top:`${(g.page.top-boardRect.top)/u+note.position.y*g.scale}px`,width:`${width}px`,height:`${height}px`,fontSize:`${g.fontSize}px`,transform:`scale(${g.scale})`});
      node.style.setProperty('--link-hit-base',`${5/g.scale}px`);
      node.style.setProperty('--link-box-height',`${height}px`);node.style.setProperty('--link-box-width',`${width}px`);
      node.style.setProperty('--link-description-lines',String(Math.max(1,Math.floor((height-4)/(g.fontSize*1.25)+.001)-1)));
      node.dataset.mirror=String(!!g.lane.mirror);
      node.classList.toggle('selected',session.selected===note.id||linkedFocus===note.id);
      node.classList.toggle('ai-note',note.ai===true);node.classList.toggle('ai-current',note.ai===true&&(members||currentAiMembers(session.aiHistory)).has(note.id));
      if(!gesture||original!==gesture.note)updateLabel(node,note);

  }
  function bottom() {let result=0;for(const {node}of nodes.values()){const scale=Number(node.style.transform.match(/[\d.]+/)?.[0])||1;result=Math.max(result,node.offsetTop+node.offsetHeight*scale+6);}return result;}
  function schedule() {if(!frame)frame=requestAnimationFrame(()=>{frame=0;if(gesture){renderOne(gesture.note);onPreview?.(gesture.note);}});}
  function pointerPart(event,note,node) {
    // Chromium rounds transformed hit regions more aggressively than their
    // painted bounds at overview zoom. Use the floating pointer coordinates,
    // not the browser's possibly neighbouring handle target or rounded click.
    const box=node.getBoundingClientRect(),screen=reader.getPageScale(note.pageIndex)*unit();
    const hit=Math.min(5,12*screen,box.width/4,box.height/4);
    const left=Math.abs(event.clientX-box.left),right=Math.abs(event.clientX-box.right);
    const top=Math.abs(event.clientY-box.top),bottom=Math.abs(event.clientY-box.bottom);
    const x=Math.min(left,right)<=hit?(left<right?'w':'e'):'';
    const y=Math.min(top,bottom)<=hit?(top<bottom?'n':'s'):'';
    return y+x||'body';
  }
  function beginGesture(event,note,node) {
    if(event.button===0){delete node.dataset.suppressNextClick;node.dataset.pointerPart=pointerPart(event,note,node);}
    if(event.button!==0||pending||isBlocked()||!live(note)||!completeEdit())return;
    event.preventDefault();event.stopPropagation();select(note);
    const g=geometry(note),box=node.getBoundingClientRect(),part=node.dataset.pointerPart;
    const direction=part==='body'?'':part,capture=direction?node.querySelector(`[data-direction="${direction}"]`):node;
    gesture={note,node,capture,session:getSession(),pointer:event.pointerId,start:{x:event.clientX,y:event.clientY,box,g},direction,preview:structuredClone(note),changed:false,invalid:false};
    if(!direction){
      gesture.before=boardTransform(workspace);gesture.startPoint=event;
      gesture.axis=axisGesture(event,applyMove);
      gesture.untrack=workspace.trackObjectDrag(event,move,end);
    }
    capture.setPointerCapture(event.pointerId);
    node.addEventListener('pointermove',move);node.addEventListener('pointerup',end);node.addEventListener('pointercancel',cancelGesture);
    node.addEventListener('lostpointercapture',cancelGesture);
  }
  function move(event) {
    const g=gesture;if(!g||event.pointerId!==g.pointer)return;
    applyMove(g.axis?g.axis.point(event):event);
  }
  function applyMove(event){
    const g=gesture;if(!g)return;
    if(g.session!==getSession()){cancelGesture();return;}
    const dx=event.clientX-g.start.x,dy=event.clientY-g.start.y;
    if(!g.changed&&Math.hypot(dx,dy)<3){
      if(g.direction)return;
      const d=boardDragDelta(g.startPoint,event,g.before,boardTransform(workspace));
      if(Math.hypot(d.x,d.y)*g.before.scale<3)return;
    }
    g.changed=true;
    if(g.direction){
      const start=g.start.g,origin=g.note;
      const box=resizeLinkBox({x:origin.position.x,y:origin.position.y,...origin.cardSize,height:linkDisplayHeight(origin,start.fontSize)},g.direction,dx/start.screen,dy/start.screen,start.points,linkMinimumHeight(origin,start.fontSize));
      g.preview.position={x:box.x,y:box.y};
      g.preview.cardSize={width:box.width,height:box.height<=linkMinimumHeight(origin,start.fontSize)?linkCompactHeight(origin):box.height};
    }else{
      const transform=boardTransform(workspace);
      event=boardDragPoint(g.startPoint,event,g.before,transform);
      const hit=reader.notesHit(event.clientX,event.clientY);g.invalid=!hit;
      if(hit){
        // The continuous board owns the drag. The reference page is selected
        // by the box's top edge and may start below it in an inter-page gap.
        const lane=reader.getNotesClientRect(hit.pageIndex);
        const zoom=transform.scale/g.before.scale;
        const top=clamp(event.clientY-(g.start.y-g.start.box.top)*zoom,lane.top,lane.bottom-g.start.box.height*zoom);
        g.preview.pageIndex=reader.notesPageAt(top,hit.pageIndex);
        const target=geometry(g.preview);
        const pageRatio=g.preview.pageIndex===g.note.pageIndex?1:g.start.g.screen*zoom/target.screen;
        g.preview.cardSize.width=Math.min(g.note.cardSize.width*pageRatio,target.points);
        const compact=linkDisplayHeight(g.note,g.start.g.fontSize)===linkMinimumHeight(g.note,g.start.g.fontSize);
        g.preview.cardSize.height=g.preview.pageIndex===g.note.pageIndex?g.note.cardSize.height:
          compact?linkCompactHeight(g.note):g.note.cardSize.height*pageRatio;
        const left=event.clientX-(g.start.x-g.start.box.left)*zoom;
        g.preview.position={x:clamp((left-target.lane.left)/target.screen,0,target.points-g.preview.cardSize.width),
          y:(top-target.page.top)/target.screen};
      }
    }
    schedule();
  }
  function end(event) {
    const g=gesture;if(!g||event.pointerId!==g.pointer)return;
    if(g.changed)move(event);
    const changed=g.changed&&!g.invalid&&g.session===getSession()&&live(g.note),patch=g.preview;
    cleanup();
    if(g.changed){g.node.dataset.suppressNextClick='true';g.node.dataset.stationaryClicks='0';}
    if(changed && (patch.pageIndex!==g.note.pageIndex || patch.position.x!==g.note.position.x || patch.position.y!==g.note.position.y || patch.cardSize.width!==g.note.cardSize.width || patch.cardSize.height!==g.note.cardSize.height)){
      Object.assign(g.note,{pageIndex:patch.pageIndex,position:patch.position,cardSize:patch.cardSize,updatedAt:new Date().toISOString()});onCommit(g.note);
    }
    renderOne(g.note);onPreview?.(g.note);
  }
  function cleanup() {
    cancelAnimationFrame(frame);frame=0;const g=gesture;gesture=null;if(!g)return;g.untrack?.();g.axis?.close();
    g.node.removeEventListener('pointermove',move);g.node.removeEventListener('pointerup',end);g.node.removeEventListener('pointercancel',cancelGesture);g.node.removeEventListener('lostpointercapture',cancelGesture);
    if(g.capture.hasPointerCapture(g.pointer))g.capture.releasePointerCapture(g.pointer);
  }
  function cancelGesture(){if(!gesture)return;const note=gesture.note;if(gesture.changed){gesture.node.dataset.suppressNextClick='true';gesture.node.dataset.stationaryClicks='0';}cleanup();renderOne(note);onPreview?.(note);}
  function updateControls(){layer.style.setProperty('--link-hit-scale',1/unit());}
  function refreshTargetLabels(changed){
    const ids=new Set(changed.flatMap(note=>[note.id,note.cardOrigin?.id,note.cardAnchorId]));
    const affected=[...nodes.values()].filter(({note})=>isObjectTarget(note.target)&&ids.has(note.target.id));
    if(!affected.length)return;
    targetIndex=indexObjectTargets(getSession().notes);
    try{for(const {node,note}of affected)updateLabel(node,note);}finally{targetIndex=null;}
  }
  window.addEventListener('blur',cancelGesture);
  function reset(){cancel();cleanup();if(dialog.open)dialog.close();for(const {node}of nodes.values())node.remove();nodes.clear();}
  return {blankAt,start,cancel,cancelGesture,reset,render,refreshTargetLabels,renderOne,renderPreview:(original,preview)=>renderOne(original,undefined,undefined,undefined,undefined,null,preview),geometry,updateControls,title,editDescription,fit,
    highlight(id,selected,direct){const node=nodes.get(id)?.node;if(node){node.classList.toggle('selected',selected);node.classList.toggle('direct-target',direct);}},
    node:id=>nodes.get(id)?.node,
    get active(){return !!pending;},
    get editingId(){return (dialog.open&&edit?.note?.id)||gesture?.note?.id||pending?.link?.id;},
    context(note){if(live(note)){select(note);return {
      open:()=>onNavigate(note),retarget:()=>live(note)&&pickTarget(getSession(),{link:note,object:isObjectTarget(note.target)}),
      edit:()=>editDescription(note),remove:()=>onDelete(note.id)
    };}}
  };
}
