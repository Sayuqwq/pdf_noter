import {commitAiBatch,stepAiHistory,aiStepTouches} from './ai-history.js';
import {versionsOf} from './ai-versions.js';
import {semanticSnapshot} from './document-history.js';
import {placeBeside,requireInside,stageAnnotationOps} from './ai-annotation-ops.js';
import {aiBoardLayout} from './ai-board-layout.js';
import {stageImage} from './ai-image-upload.js';
import {isSourceOnlyMark} from './annotation-links.js';

const fail=message=>{throw new Error(message);};
const unit=n=>Number.isFinite(n)&&n>=0&&n<=1;
const pageNumber=(n,doc)=>Number.isInteger(n)&&n>=1&&n<=doc.pageCount?n-1:fail('PDF 页码无效。');
const identifier=id=>typeof id==='string'&&/^[\w.:-]{1,128}$/.test(id);
const clone=structuredClone;

function batchSnapshot(note) {
  // The reader replaces rects, strokes and erasure paths on commit. Sharing
  // those immutable arrays avoids copying every sample when starting a batch.
  const snapshot={...note};
  for(const key of ['position','cardSize','target','cardOrigin','importSource']){
    if(note[key])snapshot[key]=clone(note[key]);
  }
  return snapshot;
}

/** Browser tab handles are capabilities for a single open lifetime. All batches
 * act on the live document, including edits the user has not saved to disk. */
export function createAiBatches({sessions,active,blocked,historyBlocked=blocked,editingIds,measure,boardMetrics,validate,install,onRange,onDone}) {
  const perSession=new WeakMap();
  function store(s){
    if(!perSession.has(s))perSession.set(s,{open:new Map(),receipts:new Map(),completed:new Map()});
    return perSession.get(s);
  }
  function resolve(handle){
    const s=[...sessions.values()].find(s=>s.handle===handle&&!s.closing&&!s.ocrHandoff);
    if(!s)fail('目标 PDF 标签已经关闭，请重新选择已打开的文档。');
    return s;
  }
  function scopes(s){
    return [...completed(s).map(frame=>({...frame,state:'completed'})),
      ...[...store(s).open.values()].map(b=>({id:b.id,scope:b.scope,state:'editing'}))];
  }
  function completed(s){
    const frames=new Map();
    for(const entry of [...(s.viewState?.pastAiScopes||[]),...s.aiHistory.batches,...store(s).completed.values()]){
      if(entry.scope)frames.set(entry.id,{id:entry.id,scope:entry.scope});
    }
    return [...frames.values()];
  }
  async function dispatch(name,args={}) {
    if(name==='list_open_documents')return {documents:[...sessions.values()].filter(s=>!s.closing&&!s.ocrHandoff).map(s=>({
      handle:s.handle,documentId:s.doc.id,name:s.doc.name,pageCount:s.doc.pageCount,active:s===active(),
      currentPage:s===active()?active().currentAiPage??1:(s.viewState?.pageIndex??0)+1
    }))};
    const s=resolve(args.handle),{open,receipts}=store(s);
    if(name==='resolve_document')return {documentId:s.doc.id,pageCount:s.doc.pageCount};
    if(name==='style_candidates'){
      // Only the service consumes these bounded pages. Keep live text local until it is sampled.
      const notes=[], seen=new Set();
      let index=args.offset;
      for(;index<s.notes.length&&notes.length<24;index++){
        const n=s.notes[index];
        if(n.inkOnly)continue;
        const field=n.type==='link'?'description':'comment';
        const text=n[field]?.trim().slice(0,1024);
        const sample={pageIndex:n.pageIndex,type:n.type,style:n.style,color:n.color,quote:n.quote?.trim().slice(0,1024),[field]:text};
        if(!text){
          if(n.type==='link'||!(n.commentHtml||n.commentSource))continue;
          sample.commentHtml=n.commentHtml?.slice(0,4096);
          sample.commentSource=n.commentSource?.slice(0,4096);
        }
        const key=JSON.stringify([text,sample.quote,sample.commentHtml,sample.commentSource]);
        if(seen.has(key))continue;
        seen.add(key);
        notes.push(sample);
      }
      return {name:s.doc.name,notes,nextOffset:index<s.notes.length?index:null};
    }
    if(name==='get_notes'){
      const page=args.page===undefined?null:pageNumber(args.page,s.doc),offset=Math.max(0,Math.trunc(args.offset||0)),limit=Math.min(100,Math.max(1,Math.trunc(args.limit||30)));
      let all=s.notes,changes;
      if(args.batchId!==undefined){
        const batch=open.get(args.batchId);
        if(!batch)fail('未找到此标签的进行中批次。');
        if(batch.busy)fail('本批正在处理上一项请求。');
        changes=batch.changes;
        const preview=new Map(all.map(n=>[n.id,n]));
        for(const {id,after} of changes.values()){
          if(after)preview.set(id,after);else preview.delete(id);
        }
        all=[...preview.values()];
      }
      if(args.layoutOnly){
        if(page===null)fail('查看批注栏布局需要指定页码。');
        return aiBoardLayout({doc:s.doc,viewState:s.viewState,notes:all},page,{offset,limit,changes,...boardMetrics?.(s)});
      }
      const notes=all.filter(n=>page===null||n.pageIndex===page);
      const bindings=new Map(all.filter(n=>n.positionLinkId).map(n=>[n.positionLinkId,n.id]));
      const records=[];let size=0;
      for(const n of notes.slice(offset,offset+limit)){
        const item={id:n.id,type:n.type,ai:n.ai===true,page:n.pageIndex+1,quote:n.quote,markdownSource:n.commentSource,
          body:n.comment,description:n.description,target:n.target?.kind==='object'?{...n.target}:n.target&&{page:n.target.pageIndex+1,y:n.target.y},rects:n.rects,position:n.position};
        if(n.type==='highlight')item.sourceOnly=isSourceOnlyMark(n);
        for(const key of ['style','color','textColor','cardSize','positionLinkId','surface','inkOnly'])if(n[key]!==undefined)item[key]=n[key];
        if(n.cardPageIndex!==undefined)item.cardPage=n.cardPageIndex+1;
        if(n.cardOrigin)item.cardOriginId=n.cardOrigin.id;
        if(n.cardAnchorId)item.cardAnchorId=n.cardAnchorId;
        if(n.type==='ink'){item.strokeCount=n.strokes.length;item.erasureCount=n.erasures?.length||0;}
        if(n.type==='image')item.vector=!!n.svgAssetId;
        if(n.type==='link')item.boundSourceId=bindings.get(n.id)||null;
        const length=JSON.stringify(item).length;
        if(records.length&&size+length>350000)break;
        size+=length;records.push(item);
      }
      return {total:notes.length,offset,nextOffset:offset+records.length<notes.length?offset+records.length:null,notes:records};
    }
    if(name==='resolve_note_asset'||name==='read_ink_path'||name==='read_note_body'){
      const note=s.notes.find(n=>n.id===args.id);if(!note)fail('此标签没有该批注。');
      if(name==='read_note_body'){
        if(note.type==='link')fail('链接说明请从 get_notes 的 description 读取。');
        const markdown=globalThis.LeafMarkdown;
        const source=markdown.source(document.createElement('div'),note);
        const body=markdown.clipboard(source).text,offset=args.offset||0;
        if(offset>body.length)fail('正文读取偏移超出范围。');
        let end=Math.min(offset+16384,body.length);
        if(end<body.length&&/[\uD800-\uDBFF]/.test(body[end-1]))end++;
        return {markdown:body.slice(offset,end),nextOffset:end<body.length?end:null};
      }
      if(name==='resolve_note_asset'){
        const id=args.vector?note.svgAssetId:note.assetId;
        if(note.type!=='image'||!id)fail('此对象没有请求的图片。');
        return {id,mimeType:args.vector?'image/svg+xml':'image/png'};
      }
      const path=note[args.kind]?.[args.index],offset=args.offset||0;
      if(note.type!=='ink'||!path||offset>path.points.length)fail('笔迹路径或偏移无效。');
      const points=path.points.slice(offset,offset+2048),end=offset+points.length;
      return {width:path.width,color:path.color,points,nextOffset:end<path.points.length?end:null};
    }
    if(name==='get_ai_versions'||name==='step_ai_history'){
      const h=s.aiHistory,audit=versionsOf(h);
      const undo=h.batches[h.cursor-1],redo=h.batches[h.cursor];
      if(name==='get_ai_versions'){
        const offset=args.offset||0;
        if(args.version!==undefined){
          const entry=audit.versions[args.version-1];if(!entry)fail('未找到该批注版本。');
          const adopted=entry.adopted.slice(offset,offset+50);
          return {version:args.version,id:entry.id,adopted,total:entry.adopted.length,nextOffset:offset+adopted.length<entry.adopted.length?offset+adopted.length:null};
        }
        const versions=audit.versions.slice(offset,offset+50).map(({id,parent,at,pages,summary,ops,counts,adopted},i)=>
          ({version:offset+i+1,id,parent,at,pages,summary,ops,counts,adoptedCount:adopted.length}));
        return {current:audit.current,total:audit.versions.length,undo:undo?.id||null,redo:redo?.id||null,versions,nextOffset:offset+versions.length<audit.versions.length?offset+versions.length:null};
      }
      const expected=args.direction==='undo'?undo:redo;
      if(!expected||expected.id!==args.batchId)fail('版本游标已变化，请重新获取 AI 批次历史。');
      if(historyBlocked(s)||[...editingIds(s)].some(id=>aiStepTouches(h,args.direction,id)))fail('当前操作涉及正在编辑的对象或文档暂时不可写。');
      const result=stepAiHistory(s.notes,h,args.direction),previous=s.notes,generation=s.editGeneration;
      await validate(s,result);
      if(resolve(args.handle)!==s||historyBlocked(s)||previous!==s.notes||generation!==s.editGeneration||h!==s.aiHistory||
        [...editingIds(s)].some(id=>aiStepTouches(h,args.direction,id)))fail('标签或批注已变化，请重新获取历史。');
      install(s,result);
      return {current:versionsOf(s.aiHistory).current,applied:result.applied,skipped:result.skipped};
    }
    const id=args.batchId;
    if(!identifier(id))fail('批次编号无效。');
    const batch=open.get(id);
    let past=receipts.get(id);
    if(!past&&!batch){
      const prior=s.aiHistory.audit?.versions.find(v=>v.id===id);
      if(prior||s.aiHistory.batches.some(b=>b.id===id)){
        past={batchId:id,status:'committed'};
        if(prior?.summary)past.summary=prior.summary;
      }
    }
    if(name==='batch_status')return past??{batchId:id,status:batch?'editing':'unknown',count:batch?.changes.size??0};
    if(past){
      if(name==='commit_batch'||name==='begin_batch'||name==='cancel_batch')return past;
      fail('该批次已经结束。');
    }
    if(blocked(s))fail('文档正在关闭或处理存储冲突，请稍后重试。');
    if(name==='begin_batch'){
      const scope=args.scope;
      if(![scope?.start,scope?.end].every(p=>p&&Number.isInteger(p.pageIndex)&&p.pageIndex>=0&&p.pageIndex<s.doc.pageCount&&unit(p.y))||
        scope.start.pageIndex>scope.end.pageIndex||scope.start.pageIndex===scope.end.pageIndex&&scope.start.y>=scope.end.y)fail('编辑范围无效。');
      if(batch&&JSON.stringify(batch.scope)!==JSON.stringify(scope))fail('同一批次不能更换范围。');
      if(batch){
        const signature=refs=>JSON.stringify([refs?.mode,refs?.instructions,refs?.sources?.map(s=>s.name)]);
        if(signature(batch.noteReferences)!==signature(args.noteReferences))fail('同一批次不能更换笔记风格。');
      }
      if(!batch){
        if(open.size>=4)fail('请先完成或取消已有批次。');
        open.set(id,{id,scope:clone(scope),noteReferences:args.noteReferences,original:new Map(s.notes.map(n=>[n.id,batchSnapshot(n)])),changes:new Map(),stages:new Map(),
          aliases:new Map(),copies:new Map(),guarded:new Set(),guardLinks:new Set(),uploads:new Map(),uploadBytes:0,operationCount:0});
        onRange(s);
      }
      return {batchId:id,status:'editing',scope,noteReferences:open.get(id).noteReferences};
    }
    if(!batch)fail('请先锁定本批的编辑范围。');
    function finish(result){
      if(result.status==='committed'&&batch.noteReferences){
        result.referenceSources=batch.noteReferences.sources.map(({role,name,examples})=>({
          role,name,pages:[...new Set(examples.map(example=>example.page))]
        }));
      }
      open.delete(id);receipts.set(id,result);
      if(receipts.size>240)receipts.delete(receipts.keys().next().value);
      onRange(s);return result;
    }
    if(name==='cancel_batch')return finish({batchId:id,status:'cancelled'});
    if(name==='stage_batch'){
      if(!identifier(args.stageId))fail('请提供本次暂存的唯一编号。');
      const signature=JSON.stringify(args.operations);
      const previous=batch.stages.get(args.stageId);
      if(previous){
        if(previous.signature!==signature)fail('同一暂存编号已用于其他内容。');
        return previous.receipt;
      }
      if(!Array.isArray(args.operations)||!args.operations.length||args.operations.length>100||batch.operationCount+args.operations.length>2000)fail('单次暂存上限为 100 项，每批上限为 2000 项。');
      if(batch.busy)fail('本批正在处理上一项请求。');
      batch.busy=true;
      try{
        const {objects,...plan}=await stageAnnotationOps(s,batch,args.operations,measure);
        if(open.get(id)!==batch||resolve(args.handle)!==s)fail('批次已经结束。');
        const receipt={staged:plan.changes.size,objects};
        Object.assign(batch,plan);
        batch.operationCount+=args.operations.length;
        batch.stages.set(args.stageId,{signature,receipt});
        return receipt;
      }finally{batch.busy=false;}
    }
    if(name==='stage_image'){
      if(batch.busy)fail('本批正在处理上一项请求。');
      batch.busy=true;
      try{
        const result=await stageImage(batch,args);
        if(open.get(id)!==batch||resolve(args.handle)!==s)fail('批次已经结束。');
        return result;
      }finally{batch.busy=false;}
    }
    if(name==='commit_batch'){
      if(batch.busy)fail('本批正在处理上一项请求。');
      batch.busy=true;
      try {
        for(let attempt=0;attempt<5;attempt++){
          const generation=s.editGeneration,history=s.aiHistory,previous=s.notes,editors=editingIds(s);
          const protectedIds=new Set(editors),live=new Map(previous.map(n=>[n.id,n]));
          for(const key of batch.guarded){
            if(editors.has(key)||semanticSnapshot(live.get(key))!==semanticSnapshot(batch.original.get(key)))
              fail('关联对象已变化或正在编辑，请重新读取并创建新批次。');
          }
          if(batch.guardLinks.size){
            const inbound=records=>new Map([...records].filter(n=>batch.guardLinks.has(n.positionLinkId)).map(n=>[n.positionLinkId,n.id]));
            const original=inbound(batch.original.values()),current=inbound(previous);
            for(const key of batch.guardLinks)if(original.get(key)!==current.get(key))fail('链接已有新的绑定，请重新读取。');
          }
          for(const change of batch.changes.values()){
            const current=live.get(change.id);
            if(change.before&&current){
              try{requireInside(current,s.doc,batch.scope);}catch{protectedIds.add(current.id);}
            }
          }
          const result=commitAiBatch(previous,history,[...batch.changes.values()],{id,scope:batch.scope,editingIds:protectedIds,
            summary:args.summary,placeHumanCopy:copy=>placeBeside(copy,s,batch.scope)});
          if(result.applied.length)await validate(s,result);
          if(resolve(args.handle)!==s||blocked(s)||open.get(id)!==batch)fail('文档已关闭或当前不可编辑。');
          if(previous!==s.notes||generation!==s.editGeneration||history!==s.aiHistory||[...editors].join()!==[...editingIds(s)].join())continue;
          install(s,result);
          if(result.applied.length)store(s).completed.set(id,{id,scope:batch.scope});
          const receipt=finish({batchId:id,status:'committed',persistence:'reader_draft',saveHint:'本批已应用到页笺窗口，正式保存请使用窗口的 Ctrl+S。',scope:batch.scope,applied:result.applied,conflicts:result.conflicts,skipped:result.skipped,
            ...(result.applied.length ? {summary:result.aiHistory.audit.versions.at(-1).summary} : {})});
          onDone(s,receipt);return receipt;
        }
        fail('文档仍在变化，请重新读取并准备本批笔记。');
      } catch(error) {
        finish({batchId:id,status:'failed',error:error.message});throw error;
      }
    }
    fail('未知的 AI 操作。');
  }
  return {dispatch,scopes,completed,retire:s=>store(s).open.clear()};
}

export async function receiveAiRequests(token,api,dispatch,signal) {
  const send=(path,data)=>api('/api/ai/window/'+path,{method:'POST',signal,timeoutMs:35000,headers:{'Content-Type':'application/json'},body:JSON.stringify({token,...data})});
  while(!signal.aborted){
    try{
      const {request}=await send('next',{});
      if(!request)continue;
      let response;
      try{response={result:await dispatch(request.name,request.arguments)};}
      catch(error){response={error:error.message||String(error)};}
      await send('result',{id:request.id,...response});
    }catch{if(!signal.aborted)await new Promise(done=>setTimeout(done,700));}
  }
}
