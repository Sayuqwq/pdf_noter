import './note-editor/rich-text.js';

/** A source keeps PDF geometry; its caption may live beside another page. */
export const canRelinkMark = note => note?.type==='highlight' || note?.type==='region' ||
  (note?.type==='image' && !!note.assetId) || (note?.type==='ink' && !note.inkOnly);
export const cardPageIndex = note => note.cardPageIndex ?? note.pageIndex;
export const annotationIds = note => note.cardOrigin?[note.id,note.cardOrigin.id]:[note.id];
// Standalone captions retain the excerpt as data, without a reading-card row.
export const hasCardQuote = note => note.type!=='text' && !!note.quote?.trim();
export function hasAnnotationContent(note) {
  const visible = /[^\s\u200b\ufeff]/u;
  if (visible.test(note.comment || '')) return true;
  if (!note.commentHtml && !note.commentSource) return false;
  const probe = document.createElement('div'), rich = globalThis.LeafRichText;
  rich.render(probe, note);
  return !!probe.querySelector('img') || visible.test(rich.text(probe));
}
export const isSourceOnlyMark = note => !note.positionLinkId && !hasAnnotationContent(note);
const bodyFields=['comment','commentHtml','commentSource'];
const appearanceFields=['color','style','textColor','createdAt'];

function withoutCaption(note,updatedAt=new Date().toISOString()) {
  const source=structuredClone(note);
  source.cardAnchorId=crypto.randomUUID();
  source.updatedAt=updatedAt;
  for(const key of bodyFields)source[key]='';
  for(const key of ['position','cardSize','cardPageIndex','cardOrigin'])delete source[key];
  return source;
}

// A single record can own two independently selectable controls. Decide the
// fate of both parts before changing any record or an incoming mark binding.
export function removeBoardControls(notes, targets, captureLayout) {
  const parts=new Map();
  for(const {id,part} of targets){
    if(!parts.has(id))parts.set(id,new Set());
    parts.get(id).add(part);
  }
  const removedLinks=new Set(notes.filter(n=>n.type==='link'&&parts.get(n.id)?.has('link')).map(n=>n.id));
  const remaining=[];
  let count=0;
  for(const note of notes){
    const selected=parts.get(note.id);
    const card=selected?.has('card')&&hasAnnotationContent(note);
    const image=note.type==='image'&&selected?.has('image');
    const link=removedLinks.has(note.id);
    count+=Number(!!card)+Number(!!image)+Number(link);
    if(link||(card&&(image||note.type==='text')))continue;
    if(image){
      if(hasAnnotationContent(note)){
        const layout=captureLayout(note)??{pageIndex:cardPageIndex(note),position:note.position,cardSize:note.cardSize};
        const caption=standaloneCaption(note,{...layout,position:note.position??layout.position,
          cardSize:note.cardSize??layout.cardSize});
        if(note.cardOrigin?.quote===undefined)caption.quote='';
        remaining.push(caption);
      }
      continue;
    }
    let retained=card?withoutCaption(note):note;
    if(removedLinks.has(note.positionLinkId)){
      retained={...retained,updatedAt:new Date().toISOString()};
      delete retained.positionLinkId;
    }
    remaining.push(retained);
  }
  return {notes:remaining,count};
}

export function cardSizeAfterTransfer(layout, quoteVisible, headerHeight=layout.headerHeight) {
  const size=structuredClone(layout.cardSize);
  // Compact cards always reserve their single metadata row, including text-only
  // captions. A source change does not add another line or alter the body box.
  if([2,3].includes(size?.layoutVersion))return size;
  const quoteDelta=Number.isFinite(layout.quoteHeight) && layout.quoteHeight>0
    ? (Number(quoteVisible)-Number(!!layout.quoteVisible))*layout.quoteHeight : 0;
  const headerDelta=Number.isFinite(headerHeight) && Number.isFinite(layout.headerHeight)
    ? headerHeight-layout.headerHeight : 0;
  if(size && (quoteDelta || headerDelta)) {
    size.height=Math.max(layout.minHeight||0,size.height+quoteDelta+headerDelta);
  }
  return size;
}

/** A detached caption has no PDF geometry or primary image asset. */
export function standaloneCaption(note, layout, fallbackId=note.id, preserveSource=true) {
  const text={id:note.cardOrigin?.id||fallbackId,type:'text',
    pageIndex:layout.pageIndex??cardPageIndex(note),quote:note.cardOrigin?.quote??note.quote??'',
    position:structuredClone(layout.position),cardSize:cardSizeAfterTransfer({...layout,quoteVisible:hasCardQuote(note)},false),
    updatedAt:new Date().toISOString()};
  for(const key of bodyFields)text[key]=note[key]||'';
  const anchor=note.cardAnchorId||note.cardOrigin?.id||note.id;
  if(anchor!==text.id)text.cardAnchorId=anchor;
  for(const key of appearanceFields)if(note[key]!==undefined)text[key]=structuredClone(note[key]);
  const origin=note.cardOrigin?note.cardOrigin.importSource:(preserveSource?note.importSource:null);
  if(origin)text.importSource=structuredClone(origin);
  return text;
}

/** Split a linked caption without removing or recreating its PDF source. */
export function unlinkHighlight(notes, {id, card, createId}) {
  const source=notes.find(note=>note.id===id);
  if(!canRelinkMark(source)||!card)return null;
  const caption=standaloneCaption(source,card,source.cardOrigin?.id||createId(),false);
  const occupied=notes.flatMap(note=>note===source?[note.id]:annotationIds(note));
  if(!caption.id||occupied.includes(caption.id))return null;
  // Reserve a fresh identity if a new caption is later typed on this mark.
  const mark=withoutCaption(source,caption.updatedAt);
  return {notes:[...notes.map(note=>note===source?mark:note),caption],captionId:caption.id};
}

/** Atomic record replacement; callers capture visible card geometry first. */
export function relinkAnnotations(notes,{sourceId,targetId,sourceCard,targetCard,createId,adoptTarget=true}) {
  const source=notes.find(note=>note.id===sourceId),target=notes.find(note=>note.id===targetId);
  if(!canRelinkMark(source)||!target||(!targetCard && target.type!=='link'))return null;
  if(target.type==='link'){
    if(source.positionLinkId===targetId)return {notes,unchanged:true};
    const split=sourceCard?unlinkHighlight(notes,{id:sourceId,card:sourceCard,createId}):null;
    if(sourceCard&&!split)return null;
    const now=new Date().toISOString();
    const previous=(split?.notes||notes).find(n=>n.positionLinkId===targetId);
    const next=(split?.notes||notes).map(n=>{
      if(n.id===sourceId)return {...n,positionLinkId:targetId,updatedAt:now};
      if(n===previous){const unlinked={...n,updatedAt:now};delete unlinked.positionLinkId;return unlinked;}
      // Taking a link as a human target protects it from an independent AI batch undo.
      if(adoptTarget && n.id===targetId && n.ai){const adopted={...n};delete adopted.ai;return adopted;}
      return n;
    });
    return {notes:next,sourceCaptionId:split?.captionId,sourceDisconnected:!!sourceCard||!!source.positionLinkId,targetDisconnected:!!previous};
  }
  if(sourceId===targetId)return {notes,unchanged:true};
  const s=structuredClone(source),t=structuredClone(target);
  const next=notes.map(note=>note===source?s:note===target?t:note);
  let sourceCaptionId=null;
  if(sourceCard){
    const caption=standaloneCaption(source,sourceCard,source.cardOrigin?.id||createId(),false);
    sourceCaptionId=caption.id;next.push(caption);
  }
  delete s.positionLinkId;
  delete s.cardOrigin;
  if(t.cardOrigin)s.cardOrigin=structuredClone(t.cardOrigin);
  else if(t.type==='text'){
    s.cardOrigin={id:t.id,quote:t.quote||''};
    if(t.importSource)s.cardOrigin.importSource=structuredClone(t.importSource);
  }
  const anchor=t.cardAnchorId||t.cardOrigin?.id||t.id;
  if(anchor===(s.cardOrigin?.id||s.id))delete s.cardAnchorId;else s.cardAnchorId=anchor;
  for(const key of bodyFields)s[key]=t[key]||'';
  s.position=structuredClone(targetCard.position);s.cardSize=cardSizeAfterTransfer({...targetCard,quoteVisible:hasCardQuote(target)},hasCardQuote(s));
  if(targetCard.pageIndex===s.pageIndex)delete s.cardPageIndex;else s.cardPageIndex=targetCard.pageIndex;
  s.updatedAt=new Date().toISOString();
  if(t.type==='text')next.splice(next.indexOf(t),1);
  else {
    for(const key of bodyFields)t[key]='';
    for(const key of ['position','cardSize','cardPageIndex','cardOrigin'])delete t[key];
    t.cardAnchorId=crypto.randomUUID();
    t.updatedAt=s.updatedAt;
  }
  return {notes:next,sourceCaptionId,sourceDisconnected:!!sourceCard||!!source.positionLinkId,targetDisconnected:t.type!=='text'};
}
