import {readingPointer,readingBounds} from './view-rotation.js';
import {isObjectTarget,objectTargetLabel,indexObjectTargets,resolveObjectTarget} from './object-targets.js';
import {axisGesture} from './object-movement.js';
import {boardControlLimits,boardDragDelta,boardDragPoint,boardTransform} from './board-geometry.js';
import {resizeOnSheet} from './edge-resize.js';
import {currentAiMembers} from './ai-versions.js';
import {captureTopAnchor,positionLinkTitle,linkCompactHeight,linkMinimumHeight,linkDisplayHeight,explicitLinkHeight} from './link-position.js';
import {FIT_ALLOWANCE} from './card-autofit.js';
import {CARD_TEXT_SIZE,maxCardLayoutWidth} from './card-dom.js';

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
    const page=pageIndex==null?'':pageIndex+1,label=object?(destination?.title||'对象链接'):positionLinkTitle(note.target,outline),description=note.description||'';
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

export function measurePositionLink(note,host,outline,{fontSize,points},{initial=false,width:fixedWidth,destination,previousDescription}={}) {
    const probe=createLinkFace();
    setLinkLabel(probe,note,outline,destination);
    Object.assign(probe.style,{visibility:'hidden',width:'max-content',fontSize:`${fontSize}px`});
    probe.querySelector('.position-link-description').style.webkitLineClamp='unset';
    host.append(probe);
    try {
      let width=fixedWidth;
      if(width==null){
        const natural=clamp(probe.offsetWidth+1,Math.min(56,points),points*(initial ? .4 : 1));
        width=Math.min(points,natural+(initial?0:FIT_ALLOWANCE));
      }
      // A saved width may exceed the available lane. Wrap at the painted width.
      probe.style.width=Math.min(width,points)+'px';
      const fittedHeight=record=>Math.max(linkMinimumHeight(record,fontSize),Math.ceil(parseFloat(getComputedStyle(probe).height)))+FIT_ALLOWANCE;
      const height=fittedHeight(note);
      let extra=0;
      if(previousDescription!==undefined){
        const before={...note,description:previousDescription};
        const displayed=linkDisplayHeight(before,fontSize);
        if(displayed>linkMinimumHeight(before,fontSize)){
          setLinkLabel(probe,before,outline,destination);
          extra=Math.max(0,displayed-explicitLinkHeight(before,fittedHeight(before)));
        }
      }
      return {width,height:explicitLinkHeight(note,height+extra)};
    } finally {probe.remove();}
}

/** Dedicated pending input: browsing/selection changes must not cancel creation. */
export function createPositionLinks({workspace,reader,dragAxis=axisGesture,board,getSession,tabAnnotations,isBlocked,completeEdit,clearSelection,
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
    const scale=reader.getPageScale(note.pageIndex),boardUnit=unit();
    return {page,lane,points:maxCardLayoutWidth(lane.width/boardUnit,scale),screen:scale*boardUnit,scale,boardUnit,fontSize};
  }
  function paintedBox(note,g) {
    const width=Math.min(note.cardSize.width,g.points)*g.screen;
    const limits=boardControlLimits(g.lane,width,g.boardUnit);
    return {width,left:clamp(g.lane.left+note.position.x*g.screen,limits.left,limits.right),
      top:clamp(g.page.top+note.position.y*g.screen,limits.top,limits.bottom)};
  }
  // Map the painted top-left back to the link's page coordinates. Preserve
  // old edge positions and oversize dimensions on axes that did not move.
  function movedPlacement(note,left,top,laneIndex,source=geometry(note)) {
    const before=paintedBox(note,source);
    const lane=laneIndex===note.pageIndex?source.lane:reader.getNotesClientRect(laneIndex);
    const limits=boardControlLimits(lane,before.width,source.boardUnit);
    top=clamp(top,limits.top,limits.bottom);
    const epsilon=Math.min(.25,source.boardUnit/32);
    const sameTop=Math.abs(top-before.top)<=epsilon;
    const pageIndex=sameTop&&lane.mirror===source.lane.mirror?note.pageIndex:reader.notesPageAt(top,laneIndex);
    const samePage=pageIndex===note.pageIndex;
    const target=samePage?source:geometry({pageIndex});
    let cardSize=note.cardSize;
    if(!samePage&&source.scale!==target.scale){
      const ratio=source.scale/target.scale;
      const compact=linkDisplayHeight(note,source.fontSize)===linkMinimumHeight(note,source.fontSize);
      cardSize={...cardSize,width:cardSize.width*ratio,height:compact?linkCompactHeight(note):cardSize.height*ratio};
    }
    const width=Math.min(cardSize.width,target.points)*target.screen;
    const bounds=boardControlLimits(target.lane,width,target.boardUnit);
    left=clamp(left,bounds.left,bounds.right);
    return {pageIndex,cardSize,position:{
      x:samePage&&Math.abs(left-before.left)<=epsilon?note.position.x:(left-target.lane.left)/target.screen,
      y:samePage&&sameTop?note.position.y:(top-target.page.top)/target.screen
    }};
  }
  function nudge(note,dx,dy) {
    const g=geometry(note);if(!g)return null;
    const box=paintedBox(note,g);
    return movedPlacement(note,box.left+dx,box.top+dy,note.pageIndex,g);
  }
  function autoSize(note,options) {
    const g=geometry(note);if(!g)return note.cardSize;
    return measurePositionLink(note,layer,getSession().outline||[],g,{...options,destination:destination(note)});
  }
  function blankAt(target,point) {
    if(!getSession().doc||isBlocked()||!target.closest('#canvas-sheet')||target.closest(`${excluded},.pdf-page`))return null;
    const hit=reader.notesHit(readingPointer(point).clientX,readingPointer(point).clientY);if(!hit)return null;
    const page=reader.getPageClientRect(hit.pageIndex),lane=reader.getNotesClientRect(hit.pageIndex);
    if(readingPointer(point).clientY<page.top||readingPointer(point).clientY>page.bottom)return null;
    const screen=page.width/getSession().doc.pages[hit.pageIndex].width;
    return {pageIndex:hit.pageIndex,position:{x:(readingPointer(point).clientX-lane.left)/screen,y:(readingPointer(point).clientY-page.top)/screen}};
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
    const el=event.target.closest('.pdf-page'),hit=el?{pageIndex:Number(el.dataset.pageIndex)}:reader.notesHit(readingPointer(event).clientX,readingPointer(event).clientY);
    if(!hit)return;
    // Reject missing spread cells, even when the continuous notes board spans them.
    const clicked=reader.getPageClientRect(hit.pageIndex);
    if(!clicked||readingPointer(event).clientY<clicked.top||readingPointer(event).clientY>clicked.bottom)return;
    const explicit=getJumpPage?.();
    const target=Number.isInteger(explicit)?{pageIndex:explicit}:captureTopAnchor({pages:reader.pages,viewport:readingBounds(workspace.viewport),stage:readingBounds(reader.stage),unit:unit(),
      side:reader.readingMode==='double'?reader.pages[hit.pageIndex].side:null});
    if(!target)return;
    const anchoredPage=reader.getPageClientRect(target.pageIndex);
    target.y=(readingBounds(workspace.viewport).top-anchoredPage.top)/anchoredPage.height;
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
    note.cardSize=autoSize(note,{initial:true});
    const g=geometry(note),box=paintedBox(note,g);
    note.position={x:(box.left-g.lane.left)/g.screen,y:(box.top-g.page.top)/g.screen};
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
      const previousDescription=note.description??'';
      if(value!==previousDescription){
        const size=descriptionSize(note,value);
        note.description=value;note.cardSize=size;
        note.updatedAt=new Date().toISOString();onCommit();render();
      }
    }
    if(dialog.open)dialog.close();
  }
  function descriptionSize(note,description){
    return autoSize({...note,description},{width:note.cardSize.width,previousDescription:note.description||''});
  }
  dialog.querySelector('form').addEventListener('submit',event=>{event.preventDefault();if(event.submitter?.value==='save')saveDescription();else dialog.close();});
  dialog.addEventListener('cancel',event=>{event.preventDefault();if(!descriptionComposing)saveDescription();});
  dialog.addEventListener('close',()=>{edit=null;descriptionComposing=false;});
  function fit(note,axis='both') {
    if(pending||isBlocked()||!live(note)||!completeEdit())return;
    cancelGesture();select(note);
    const size=autoSize(note,{width:axis==='height'?note.cardSize.width:undefined});
    if(axis==='width')size.height=note.cardSize.height;
    const g=geometry(note);
    const x=axis==='height'||size.width===note.cardSize.width?note.position.x:
      (paintedBox({...note,cardSize:size},g).left-g.lane.left)/g.screen;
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
    if(tabAnnotations)tabAnnotations.insert(layer,node,note);else layer.append(node);
    nodes.set(note.id,{node,note});return node;
  }
  function render() {
    if(pending?.link&&!live(pending.link))cancel();
    if(workspace.cameraActive&&!workspace.cameraPreparing)return bottom();
    const session=getSession(),ids=new Set(),boardRect=readingBounds(board),u=unit();updateControls();
    const linkedFocus=session.notes.find(n=>n.id===session.selected)?.positionLinkId;
    const members=currentAiMembers(session.aiHistory);
    const links=session.notes.filter(n=>n.type==='link'&&!tabAnnotations?.pending(n));
    targetIndex=links.some(n=>isObjectTarget(n.target))?indexObjectTargets(session.notes):null;
    try { for(const original of links) {
      ids.add(original.id);renderOne(original,boardRect,u,session,linkedFocus,members);
    }
    } finally {targetIndex=null;}
    for(const [id,entry]of nodes)if(!ids.has(id)){entry.node.remove();nodes.delete(id);}
    return bottom();
  }
  function renderOne(original,boardRect=readingBounds(board),u=unit(),session=getSession(),linkedFocus=session.notes.find(n=>n.id===session.selected)?.positionLinkId,members=null,preview=null) {
      const note=preview||(gesture?.note===original?gesture.preview:original),g=geometry(note);if(!g)return;
      let entry=nodes.get(note.id);
      if(entry&&entry.note!==original){entry.node.remove();nodes.delete(note.id);entry=null;}
      const node=entry?.node||createNode(original),box=paintedBox(note,g),width=box.width/g.screen,height=linkDisplayHeight(note,g.fontSize);
      Object.assign(node.style,{left:`${(box.left-boardRect.left)/u}px`,top:`${(box.top-boardRect.top)/u}px`,width:`${width}px`,height:`${height}px`,fontSize:`${g.fontSize}px`,transform:`scale(${g.scale})`});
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
    const box=readingBounds(node),screen=reader.getPageScale(note.pageIndex)*unit();
    const hit=Math.min(5,12*screen,box.width/4,box.height/4);
    const left=Math.abs(readingPointer(event).clientX-box.left),right=Math.abs(readingPointer(event).clientX-box.right);
    const top=Math.abs(readingPointer(event).clientY-box.top),bottom=Math.abs(readingPointer(event).clientY-box.bottom);
    const x=Math.min(left,right)<=hit?(left<right?'w':'e'):'';
    const y=Math.min(top,bottom)<=hit?(top<bottom?'n':'s'):'';
    return y+x||'body';
  }
  function beginGesture(event,note,node) {
    if(event.button===0){delete node.dataset.suppressNextClick;node.dataset.pointerPart=pointerPart(event,note,node);}
    if(event.button!==0||pending||isBlocked()||!live(note)||!completeEdit())return;
    event.preventDefault();event.stopPropagation();select(note);
    const g=geometry(note),box=readingBounds(node),part=node.dataset.pointerPart;
    const direction=part==='body'?'':part,capture=direction?node.querySelector(`[data-direction="${direction}"]`):node;
    gesture={note,node,capture,session:getSession(),pointer:event.pointerId,start:{x:readingPointer(event).clientX,y:readingPointer(event).clientY,box},direction,preview:{...note},changed:false};
    gesture.before=boardTransform(workspace);gesture.startPoint=event;
    if(!direction)gesture.axis=dragAxis(event,applyMove,[node],'link',box);
    else gesture.magnet=dragAxis.resize?.(node,note,'link',()=>{if(gesture?.lastPoint)applyMove(gesture.lastPoint);});
    gesture.untrack=workspace.trackObjectDrag(event,move,end,direction);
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
    g.lastPoint=event;
    if(g.session!==getSession()){cancelGesture();return;}
    const transform=boardTransform(workspace);
    const delta=boardDragDelta(g.startPoint,event,g.before,transform);
    const dx=!g.direction||/[ew]/.test(g.direction)?delta.x:0;
    const dy=!g.direction||/[ns]/.test(g.direction)?delta.y:0;
    const travel=g.untrack.travel;
    if(!g.changed&&!travel?.hasRawMotion&&Math.hypot(dx,dy)*g.before.scale<3)return;
    g.changed=true;
    if(g.direction){
      const origin=g.note,live=geometry(origin),unit=live.screen,minHeight=linkMinimumHeight(origin,live.fontSize);
      const paper=live.lane,anchors=boardControlLimits(paper,0,live.boardUnit);
      const bounds={...anchors,bottom:paper.bottom};
      const factor=transform.scale/g.before.scale;
      const fixedBottom=transform.top+(g.start.box.bottom-g.before.top)*factor;
      // Shrinking from the north must stop at the last valid top anchor
      // without shifting the opposite edge when the result is painted.
      const minimum=g.direction.includes('n')?Math.max(minHeight*unit,Math.min(paper.bottom,fixedBottom)-anchors.bottom):minHeight*unit;
      const box=resizeOnSheet(g.start.box,g.startPoint,g.before,transform,{direction:g.direction,point:event,
        bounds,paper,minWidth:Math.min(56,live.points)*unit,minHeight:minimum,maxHeight:1e6*unit,travel,snap:g.magnet?.project});
      const x=(box.left-(transform.left+(g.start.box.left-g.before.left)*factor))/unit;
      const y=(box.top-(transform.top+(g.start.box.top-g.before.top)*factor))/unit;
      const dw=(box.width-g.start.box.width*factor)/unit,dh=(box.height-g.start.box.height*factor)/unit;
      const tolerance=live.boardUnit/(32*unit);
      g.preview.position={x:Math.abs(x)<=tolerance?origin.position.x:(box.left-live.lane.left)/unit,
        y:Math.abs(y)<=tolerance?origin.position.y:(box.top-live.page.top)/unit};
      const height=linkDisplayHeight(origin,live.fontSize)+dh;
      g.preview.cardSize={width:Math.abs(dw)<=tolerance?origin.cardSize.width:box.width/unit,
        height:Math.abs(dh)<=tolerance?origin.cardSize.height:height<=minHeight+.00001?linkCompactHeight(origin):height};
    }else{
      const raw=boardDragPoint(g.startPoint,event.unsnapped??event,g.before,transform);
      event=boardDragPoint(g.startPoint,event,g.before,transform);
      const hit=reader.notesHit(readingPointer(raw).clientX,readingPointer(raw).clientY);
      const zoom=transform.scale/g.before.scale;
      const left=readingPointer(event).clientX-(g.start.x-g.start.box.left)*zoom;
      const top=readingPointer(event).clientY-(g.start.y-g.start.box.top)*zoom;
      // Crossing the original PDF keeps the last notes lane until the
      // pointer enters the other one. A release anywhere commits this preview.
      Object.assign(g.preview,movedPlacement(g.note,left,top,hit?.pageIndex??g.preview.pageIndex));
    }
    schedule();
  }
  function end(event) {
    const g=gesture;if(!g||event.pointerId!==g.pointer)return;
    move(event);
    const changed=g.changed&&g.session===getSession()&&live(g.note),patch=g.preview;
    cleanup();
    if(g.changed){g.node.dataset.suppressNextClick='true';g.node.dataset.stationaryClicks='0';}
    if(changed && (patch.pageIndex!==g.note.pageIndex || patch.position.x!==g.note.position.x || patch.position.y!==g.note.position.y || patch.cardSize.width!==g.note.cardSize.width || patch.cardSize.height!==g.note.cardSize.height)){
      Object.assign(g.note,{pageIndex:patch.pageIndex,position:patch.position,cardSize:patch.cardSize,updatedAt:new Date().toISOString()});onCommit(g.note);
    }
    renderOne(g.note);onPreview?.(g.note);
  }
  function cleanup() {
    cancelAnimationFrame(frame);frame=0;const g=gesture;gesture=null;if(!g)return;g.untrack?.();g.axis?.close();g.magnet?.close();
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
  function reset(){cancel();cleanup();if(dialog.open)dialog.close();layer.replaceChildren();nodes.clear();}
  return {blankAt,start,cancel,cancelGesture,reset,render,refreshTargetLabels,renderOne,renderPreview:(original,preview)=>renderOne(original,undefined,undefined,undefined,undefined,null,preview),movedPlacement,nudge,updateControls,title,editDescription,descriptionSize,fit,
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
