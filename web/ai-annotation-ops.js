import {canRelinkMark,cardPageIndex,hasAnnotationContent,relinkAnnotations,unlinkHighlight,standaloneCaption} from './annotation-links.js';
import {createObjectTarget,isObjectTarget,objectTargetLabel,resolveObjectTarget} from './object-targets.js';
import {PDF_HIGHLIGHT_STYLES} from './leaf-highlight.js';
import {linkCompactHeight} from './link-position.js';
import {inkBounds,inkHit,inkHasVisiblePixels} from './ink-erasure.js';
import {semanticSnapshot} from './document-history.js';
import {cardDisplayScale,cardZoomLevel,withCardZoom} from './card-dom.js';
import {layoutReference} from './layout-reference.js';

const fail = message => { throw Error(message); };
const unit = n => Number.isFinite(n) && n>=0 && n<=1;
const pageIndex = (page,doc) => Number.isInteger(page)&&page>=1&&page<=doc.pageCount ? page-1 : fail('PDF 页码无效。');
const clamp = (n,min,max) => Math.max(min,Math.min(max,n));
function yLimits(scope,index) {
  return [index===scope.start.pageIndex?scope.start.y:0,index===scope.end.pageIndex?scope.end.y:1];
}
function requireAnchor(scope,index,y,bottom=false) {
  const [first,last]=yLimits(scope,index);
  if(index<scope.start.pageIndex||index>scope.end.pageIndex||!Number.isFinite(y)||y<first-1e-9||
      (bottom?y>last+1e-9:y>last||y===last&&last!==1))fail('此操作超出了本批已框出的编辑范围。');
}
function requireBoardAnchor(scope,doc,index,points,bottom=false) {
  while(points<0 && index>scope.start.pageIndex)points+=doc.pages[--index].height;
  while(points>doc.pages[index].height && index<scope.end.pageIndex)points-=doc.pages[index++].height;
  requireAnchor(scope,index,points/doc.pages[index].height,bottom);
}
export function requireInside(note,doc,scope) {
  const i=note.pageIndex;
  if(note.rects?.length) {
    for(const [,top,,height] of note.rects){
      if(note.type==='image' && note.surface==='notes'){
        requireBoardAnchor(scope,doc,i,top*doc.pages[i].height);
        requireBoardAnchor(scope,doc,i,(top+height)*doc.pages[i].height,true);
      }else{
        requireAnchor(scope,i,top);
        requireAnchor(scope,i,top+height,true);
      }
    }
  }else requireAnchor(scope,i,note.position.y/doc.pages[i].height);
}
function markdownFields(value) {
  if(typeof value!=='string')fail('正文需要 Markdown 文字。');
  if(!value.trim())return {comment:'',commentHtml:'',commentSource:''};
  const M=globalThis.LeafMarkdown,R=globalThis.LeafRichText;
  const raw=M.parseBlocks(value),rendered=M.render(raw);
  return M.validate({comment:R.text(rendered),commentHtml:R.html(rendered),commentSource:R.html(raw)});
}
function validateRects(rects,overflow=false) {
  if(!Array.isArray(rects)||!rects.length||rects.some(r=>!Array.isArray(r)||r.length!==4||
    !r.every(Number.isFinite)||r[2]<=0||r[3]<=0||!overflow&&(!r.every(unit)||r[0]+r[2]>1.000001||r[1]+r[3]>1.000001)))fail('原文标记矩形无效。');
  return structuredClone(rects);
}
function strokeBounds(note,doc) {
  const page=doc.pages[note.pageIndex],box=inkBounds(note,page);
  if(!box)fail('笔迹缺少有效的路径。');
  return [[box.x/page.width,box.y/page.height,box.width/page.width,box.height/page.height]];
}
function adjacentDelta(start,end,min,max,gap) {
  const distance=end-start+gap,forward=Math.max(0,max-end),backward=Math.max(0,start-min);
  if(forward>=distance)return distance;
  if(backward>=distance)return -distance;
  return forward>=backward?forward:-backward;
}

// Mutates only a fresh copy. Exact word highlights keep their glyph positions.
export function placeBeside(copy,{doc,viewState},scope) {
  const page=doc.pages[copy.pageIndex];
  if(copy.position){
    const card=cardPageIndex(copy),size=doc.pages[card],[top,bottom]=yLimits(scope,card);
    const link=copy.type==='link',scale=link?1:cardDisplayScale(copy);
    const height=(copy.cardSize?.height||48)*scale;
    const dy=adjacentDelta(copy.position.y,copy.position.y+height,top*size.height,bottom*size.height,8);
    if(Math.abs(dy)>=height)copy.position.y+=dy;
    else {
      const lane=link?size.width:layoutReference(viewState).paperWidth;
      const width=(copy.cardSize?.width||150)*scale*(link?1:lane/size.width);
      const dx=adjacentDelta(copy.position.x,copy.position.x+width,0,lane,8);
      if(Math.abs(dx)>=width)copy.position.x+=dx;
      else {copy.position.x+=dx;copy.position.y+=dy;}
    }
  }
  if(['region','image','ink'].includes(copy.type)&&copy.rects?.length) {
    const [top,bottom]=yLimits(scope,copy.pageIndex);
    let left=Infinity,right=-Infinity,first=Infinity,last=-Infinity;
    for(const [x,y,w,h] of copy.rects){
      left=Math.min(left,x);right=Math.max(right,x+w);first=Math.min(first,y);last=Math.max(last,y+h);
    }
    let dx=adjacentDelta(left,right,0,1,8/page.width),dy=0;
    if(Math.abs(dx)<right-left){
      dy=adjacentDelta(first,last,top,bottom,8/page.height);
      if(Math.abs(dy)>=last-first)dx=0;
    }
    for(const r of copy.rects){r[0]+=dx;r[1]+=dy;}
    for(const path of [...(copy.strokes||[]),...(copy.erasures||[])]){
      for(const p of path.points){p[0]=clamp(p[0]+dx,0,1);p[1]=clamp(p[1]+dy,0,1);}
      if(path.bezierKnots){
        const moved=path.bezierKnots.map(([x,y])=>[x+dx,y+dy]);
        if(moved.every(([x,y])=>x>=0&&x<=1&&y>=0&&y<=1))path.bezierKnots=moved;
        else delete path.bezierKnots; // A clipped copy follows its clipped polyline.
      }
    }
  }
  return copy;
}

async function writeFields(note,op,session,batch,measure,objectTarget) {
  const {doc}=session,creating=op.op==='create',type=note.type;
  const previousDescription=note.description??'';
  const stamp=new Date().toISOString();
  if(op.type!==undefined&&op.type!==type)fail('不能更换对象的批注类型。');
  for(const [field,only] of Object.entries({target:['link'],description:['link'],y:['link','text'],surface:['image'],imageRef:['image'],
    inkOnly:['ink'],strokes:['ink'],rects:['highlight','image','region']})){
    if(op[field]!==undefined&&!only.includes(type))fail('该批注类型不支持 '+field+'。');
  }
  if(type==='link'&&['markdown','color','style','textColor','quote','widthPercent'].some(key=>op[key]!==undefined))
    fail('链接控件使用 description 描述以及 cardSize 尺寸。');
  if(op.page!==undefined)note.pageIndex=pageIndex(op.page,doc);
  if(type==='link'||type==='text'){
    if(op.y!==undefined){if(!unit(op.y))fail('请选择有效的页内位置。');note.position={x:note.position?.x??12,y:op.y*doc.pages[note.pageIndex].height};}
    if(!note.position&&!op.position)fail('需要批注框的位置。');
  }
  if(type==='link'){
    if(op.target) note.target=isObjectTarget(op.target)?objectTarget(op.target,note):{pageIndex:pageIndex(op.target.page,doc),y:op.target.y};
    if(!isObjectTarget(note.target)&&!Number.isFinite(note.target?.y))fail('请选择位置链接的目标。');
    note.description=op.description??note.description??'';
    note.cardSize??={width:Math.min(150,doc.pages[note.pageIndex].width*.4),height:linkCompactHeight(note)};
  }else{
    if(type==='image'){
      if(op.imageRef!==undefined){
        const asset=batch.uploads.get(op.imageRef)?.asset;
        if(!asset)fail('请先用 stage_image 完成图片上传。');
        note.assetId=asset.id;
        if(asset.svgAssetId)note.svgAssetId=asset.svgAssetId;else delete note.svgAssetId;
      }
      if(!note.assetId)fail('图片缺少本批已上传的资源。');
      note.surface=op.surface??note.surface??'notes';
    }
    if(type==='ink'){
      if(op.strokes){note.strokes=structuredClone(op.strokes);delete note.erasures;}
      if(!note.strokes?.length)fail('手绘批注需要 strokes。');
      if(op.color)for(const stroke of note.strokes)stroke.color=op.color;
      if(op.inkOnly!==undefined)note.inkOnly=op.inkOnly;
      note.rects=strokeBounds(note,doc);
    }else if(op.rects!==undefined)note.rects=validateRects(op.rects,type==='image'&&note.surface==='notes');
    if(type!=='text'&&!note.rects?.length)fail('请提供已核对的原文范围。');
    if(type==='highlight'&&((op.rects&&!op.quote)||!(op.quote??note.quote)?.trim()))fail('高亮需要已核对的原文。');
    if(type==='highlight'&&op.page!==undefined&&!creating&&op.page-1!==op.previousPage&&!op.rects)fail('移动原文标记时需要重新核对引用。');
    note.quote=op.quote??note.quote??'';
    note.style=op.style??note.style??(type==='highlight'?'underline':'light');
    if(!Object.hasOwn(PDF_HIGHLIGHT_STYLES,note.style))fail('未知的标记样式。');
    note.color=op.color??note.color??session.color;
    if(!/^#[0-9a-f]{6}$/i.test(note.color))fail('颜色格式无效。');
    if(op.textColor!==undefined)note.textColor=op.textColor;
    if(creating||op.markdown!==undefined)Object.assign(note,markdownFields(op.markdown??''));
    if(type==='text'&&!note.comment.trim())fail('无源批注需要正文。');
    if(note.positionLinkId&&note.comment?.trim())fail('该标记已绑定链接控件，请先 unlink，再添加正文。');
    if(note.inkOnly&&(hasAnnotationContent(note)||note.positionLinkId))fail('纯笔迹不能同时带批注框或链接。');
  }
  if(op.position) {
    const card=op.position.page===undefined?cardPageIndex(note):pageIndex(op.position.page,doc);
    if(type==='text'||type==='link')note.pageIndex=card;
    else if(card!==note.pageIndex)note.cardPageIndex=card;
    else delete note.cardPageIndex;
    note.position={x:op.position.x,y:op.position.y};
  }
  if(type!=='link' && (op.position||op.cardSize||op.widthPercent!==undefined) && !hasAnnotationContent(note))fail('没有正文框可供移动或拉伸。');
  if(op.cardSize)note.cardSize=type==='link'?{...op.cardSize}:withCardZoom({...op.cardSize,autoHeight:false,layoutVersion:3},cardZoomLevel(note));
  else if(type==='link'&&(creating||note.description!==previousDescription)){
    const fitted=await measure(session,note,undefined,'height',creating?undefined:{previousDescription});
    note.cardSize=fitted.cardSize;
  }
  if(type!=='link'&&hasAnnotationContent(note)){
    let fitted;
    if(!note.cardSize||(!op.cardSize&&op.widthPercent!==undefined)){
      fitted=await measure(session,note,op.widthPercent);
      note.cardSize=fitted.cardSize;
    }else if(note.cardSize.autoHeight&&op.markdown!==undefined){
      // Keep a pending layout preview in sync when the body grows at a fixed width.
      const updated=await measure(session,note,undefined,'height');
      note.cardSize={...note.cardSize,height:updated.cardSize.height};
    }
    if(!note.position){
      // An explicit size also needs a stable anchor when no position was supplied.
      const index=cardPageIndex(note),[lo,hi]=yLimits(batch.scope,index),height=doc.pages[index].height;
      const {x,y}=fitted?.position??{x:30,y:(note.rects?.[0]?.[1]??0)*height};
      note.position={x,y:clamp(y,lo*height,Math.max(lo*height,hi*height-.001))};
    }
  }
  note.updatedAt=stamp;
  return note;
}

// A stage edits a private projection. Fold repeated actions into one before/after
// pair per ID so relinking, detached captions and new objects undo together.
export async function stageAnnotationOps(session,batch,operations,measurePlacement) {
  const changes=new Map(batch.changes),aliases=new Map(batch.aliases),copies=new Map(batch.copies);
  const guarded=new Set(batch.guarded),guardLinks=new Set(batch.guardLinks),objects=[];
  const work=new Map(batch.original);
  for(const c of changes.values()){if(c.after)work.set(c.id,c.after);else work.delete(c.id);}
  function measure(s,note,widthPercent,fit,link){
    if(isObjectTarget(note.target)){
      const resolved=resolveObjectTarget([...work.values()],note.target);
      link={...link,destination:objectTargetLabel(resolved)};
    }
    return measurePlacement(s,note,widthPercent,fit,link);
  }
  const current=id=>work.get(id?.startsWith('@')?aliases.get(id.slice(1)):id);
  function targetInBatch(target, link) {
    const id=target.id?.startsWith('@')?aliases.get(target.id.slice(1)):target.id;
    const dest=resolveObjectTarget([...work.values()],{...target,id}) ||
      (createObjectTarget(work.get(id),target.part) && {note:work.get(id),part:target.part});
    if(!dest || dest.note.id===link.id)fail('对象链接需要已存在的其他对象及有效部位。');
    return createObjectTarget(dest.note,dest.part);
  }
  const {doc,handle}=session;
  function check(note,card=false){
    requireInside(note,doc,batch.scope);
    if(card&&note.position&&note.type!=='link'&&note.type!=='text'){
      const i=cardPageIndex(note);requireAnchor(batch.scope,i,note.position.y/doc.pages[i].height);
    }
  }
  function write(id,after){
    const before=batch.original.get(id)??null;
    if(after){check(after);work.set(id,after);}else work.delete(id);
    if(before===after||(!before&&!after))changes.delete(id);
    else changes.set(id,{id,before,after});
  }
  async function copy(note,remember=false,withCaption=true){
    check(note,withCaption);
    const existing=remember&&work.get(copies.get(note.id));
    if(existing)return existing;
    const next=structuredClone(note),now=new Date().toISOString();
    Object.assign(next,{id:crypto.randomUUID(),ai:true,createdAt:now,updatedAt:now});
    for(const key of ['cardOrigin','cardAnchorId','importSource','positionLinkId'])delete next[key];
    if(!withCaption&&note.type!=='text'&&note.type!=='link'){
      Object.assign(next,markdownFields(''));
      for(const key of ['position','cardSize','cardPageIndex'])delete next[key];
    }else if(hasAnnotationContent(note)&&(!next.cardSize||!next.position)){
      const measured=await layout(note);
      next.position=structuredClone(measured.position);next.cardSize=structuredClone(measured.cardSize);
    }
    placeBeside(next,session,batch.scope);check(next,true);write(next.id,next);
    if(remember)copies.set(note.id,next.id);
    return next;
  }
  function writable(note,protectBinding=false){
    check(note,true);
    const target=note.positionLinkId&&work.get(note.positionLinkId);
    return note.ai&&!(protectBinding&&target&&!target.ai)?note:copy(note,true);
  }
  async function layout(note){
    if(!hasAnnotationContent(note)||note.type==='link')return null;
    const sized=note.cardSize&&note.position?note:await measure(session,note);
    return {pageIndex:cardPageIndex(note),position:sized.position||note.position||{x:24,y:0},cardSize:sized.cardSize,quoteHeight:0,headerHeight:0};
  }
  async function preserveCaption(note){
    const caption=standaloneCaption(note,await layout(note),crypto.randomUUID(),false);
    if(!note.cardOrigin && (note.type==='image'||note.type==='ink'))caption.quote='';
    caption.ai=true;write(caption.id,caption);
    return caption.id;
  }
  function guard(note){
    guarded.add(note.id);
    if(note.type==='link')guardLinks.add(note.id);
    if(note.positionLinkId)guardLinks.add(note.positionLinkId);
  }
  function recordRelation(before,result){
    if(!result)fail('两个对象不能这样关联。');
    if(result.unchanged)return;
    const old=new Map(before.map(n=>[n.id,n])),retained=new Set();
    for(const after of result.notes){
      retained.add(after.id);const original=old.get(after.id);
      if(original===after || original&&semanticSnapshot(original)===semanticSnapshot(after))continue;
      if(original){check(original,true);guard(original);if(!original.ai)fail('不能更改人工对象的关联。');}
      const next={...after,ai:true};check(next,true);write(next.id,next);
    }
    for(const n of before)if(!retained.has(n.id)){check(n,true);guard(n);if(!n.ai)fail('不能删除人工对象。');write(n.id,null);}
  }
  const incoming=id=>[...work.values()].find(n=>n.positionLinkId===id);
  let slice=performance.now();
  for(const op of operations){
    if(performance.now()-slice>6){await new Promise(done=>setTimeout(done,0));slice=performance.now();}
    let original=op.op==='create'?null:current(op.id),target=op.targetId&&current(op.targetId);
    if(op.op==='relink' && original?.type==='link' && canRelinkMark(target))[original,target]=[target,original];
    if(op.op==='unlink' && original?.type==='link')original=incoming(original.id)||fail('此链接控件还没有绑定原文。');
    const info={op:op.op};
    if(!original&&op.op!=='create')fail('未找到当前对象或本批引用。');
    if(original)check(original);
    let n=original, resultId;
    if(op.op==='create'||op.op==='update'){
      if(original)n=await writable(original);
      const after=n?structuredClone(n):{id:crypto.randomUUID(),type:op.type,ai:true,createdAt:new Date().toISOString(),pageIndex:pageIndex(op.page,doc)};
      if(!['text','link','highlight','region','ink','image'].includes(after.type))fail('不支持该笔记类型。');
      await writeFields(after,{...op,previousPage:n?.pageIndex},session,batch,measure,targetInBatch);
      check(after,!!op.position);write(after.id,after);resultId=after.id;
    }else if(op.op==='delete'){
      if(!n.ai)fail('人工对象不能删除。');
      if(n.positionLinkId&&!current(n.positionLinkId)?.ai)fail('此标记仍绑定人工链接，原关联已保留。');
      check(n,true);
      const source=n.type==='link'&&incoming(n.id);
      if(source){if(!source.ai)fail('人工原文仍绑定该控件，保留原链接。');check(source,true);guard(source);
        const detached={...source};delete detached.positionLinkId;write(source.id,detached);}
      if(n.type==='link')guardLinks.add(n.id);
      if(source||n.positionLinkId||n.cardOrigin||op.withCaption===false)guard(n);
      if(op.withCaption===false && n.type!=='text' && n.type!=='link'&&hasAnnotationContent(n)){
        info.captionId=await preserveCaption(n);
      }
      write(n.id,null);
    }else if(op.op==='duplicate'){
      n=await copy(original,false,op.withCaption!==false);
    }else if(op.op==='relink'||op.op==='unlink'){
      if(!canRelinkMark(n))fail('请选择文字高亮、区域、图片或可关联的笔迹作为原文。');
      n=await writable(n,true);guard(n);
      if(op.op==='unlink'){
        if(n.positionLinkId){const after={...n};delete after.positionLinkId;write(n.id,after);}
        else if(hasAnnotationContent(n)){
          const rows=[...work.values()],split=unlinkHighlight(rows,{id:n.id,card:await layout(n),createId:()=>crypto.randomUUID()});
          recordRelation(rows,split);info.captionId=split.captionId;
        }
      }else{
        if(!target||target.type!=='link'&&!hasAnnotationContent(target))fail('请选择目标批注框或链接控件。');
        let t=await writable(target);
        const previousSource=t.type==='link'&&incoming(t.id);
        if(previousSource&&!previousSource.ai)t=await copy(t,true);
        if(t.id!==target.id)info.targetCopiedFrom=target.id;
        guard(t);info.sourceId=n.id;info.targetId=t.id;
        const rows=[...work.values()];
        const result=relinkAnnotations(rows,{sourceId:n.id,targetId:t.id,sourceCard:await layout(n),targetCard:await layout(t),
          createId:()=>crypto.randomUUID(),adoptTarget:false});
        recordRelation(rows,result);
        if(result.sourceCaptionId)info.captionId=result.sourceCaptionId;
      }
    }else if(op.op==='erase'){
      if(n.type!=='ink'||!['object','pixel'].includes(op.mode)||!op.points?.length||!(op.diameter>0))fail('擦除需要笔迹、模式、路径和直径。');
      if(inkHit(n,doc.pages[n.pageIndex],op.points,op.diameter)){
        if(!n.ai&&op.mode==='object')fail('人工笔迹不能删除。');
        n=await writable(n,true);guard(n);
        const dx=n.rects[0][0]-original.rects[0][0],dy=n.rects[0][1]-original.rects[0][1];
        const points=dx||dy?op.points.map(([x,y])=>[clamp(x+dx,0,1),clamp(y+dy,0,1)]):op.points;
        const next={...n,erasures:[...(n.erasures||[]),{width:op.diameter,points}]};
        if(op.mode==='object'||!inkHasVisiblePixels(next,doc.pages[n.pageIndex])){
          if(hasAnnotationContent(n))info.captionId=await preserveCaption(n);
          write(n.id,null);
        }else write(n.id,next);
      }
    }else if(op.op==='fit'){
      if(n.type!=='link'&&!hasAnnotationContent(n))fail('该对象没有可适配的批注框。');
      n=await writable(n);const fitted=await measure(session,n,undefined,op.axis||'both');
      write(n.id,{...n,position:fitted.position,cardSize:fitted.cardSize});
    }else fail('未知的批注操作。');
    resultId??=n?.id;
    if(op.ref){if(aliases.has(op.ref))fail('本批已有同名引用。');aliases.set(op.ref,resultId);}
    if(original&&resultId!==original.id)info.copiedFrom=original.id;
    const placed=work.get(resultId);
    if(placed?.position&&placed.cardSize&&(placed.type==='link'||hasAnnotationContent(placed))){
      info.position={page:cardPageIndex(placed)+1,...placed.position};
      info.cardSize={width:placed.cardSize.width,height:placed.cardSize.height};
    }
    objects.push({...info,id:resultId,...(op.ref?{ref:op.ref}:{})});
    if(changes.size>2000)fail('每批最多修改 2000 个对象。');
  }
  if(session.handle!==handle)fail('原标签已关闭。');
  return {changes,aliases,copies,guarded,guardLinks,objects};
}
