import {cardPageIndex,hasAnnotationContent} from './annotation-links.js';
import {createCardElement,setCardMetadata,getCardMinimumSize,proseLines,CARD_DISPLAY_SCALE} from './card-dom.js';
import {legacyReadingBody} from './card-layout-migration.js';
import {updateAiCardLayout} from './ai-history.js';
import {renderAnnotationContent} from './annotation-editor.js';

const quarter = 4;
const nearlyInteger = n => Math.abs(n - Math.round(n)) < .00005;

function eligible(note) {
  return note && note.type !== 'image' && note.type !== 'link' && note.cardSize?.autoHeight === false
    && note.cardSize.zoomLevel===undefined
    && hasAnnotationContent(note);
}

function signature(note) {
  return JSON.stringify([note.id,note.updatedAt,note.createdAt,note.type,cardPageIndex(note),note.position?.x,
    note.assetId,note.cardSize?.width,note.cardSize?.height,note.cardSize?.autoHeight,note.comment,note.commentHtml,note.commentSource]);
}

function records(notes,history) {
  const result = [...notes];
  for (const batch of history?.batches || []) for (const change of batch.changes) {
    if (change.before) result.push(change.before);
    if (change.after) result.push(change.after);
  }
  return result;
}

async function digest(key) {
  const bytes = await crypto.subtle.digest('SHA-256',new TextEncoder().encode(key));
  return Array.from(new Uint8Array(bytes), v=>v.toString(16).padStart(2,'0')).join('');
}

// The old renderer used integer clientWidth. A fitted frame also recorded a
// quarter-pixel width and integer height. Require this independent evidence;
// a larger hypothetical viewport alone is not proof of an unintended wrap.
function previousColumns(raw,pageWidth,reference) {
  const columns = new Set();
  for (const width of [reference.paperWidth,reference.minimapPageWidth]) {
    const rounded = Math.round(width);
    for (const column of [rounded-1,rounded,rounded+1]) {
      if (column < Math.round(reference.paperWidth) || column <= 0) continue;
      const scale = column / pageWidth;
      if (nearlyInteger(raw.cardSize.width*scale*quarter) && nearlyInteger(raw.cardSize.height*scale)) columns.add(column);
    }
  }
  return [...columns];
}

export async function measureWidthRepair(note,raw,page,reference) {
  const columns = previousColumns(raw,page.width,reference);
  // November 16 was the compact-card rollout. A date before that day or
  // an unconverted frame gives positive evidence for the original chrome.
  const legacy=raw.cardSize.layoutVersion===undefined ||
    Date.parse(raw.updatedAt||raw.createdAt)<Date.UTC(2026,10,15,16);
  if (!columns.length && !legacy) return 0;
  const scratch = document.createElement('div');
  scratch.className = 'bookx-card-measure'; scratch.inert = true;
  scratch.style.cssText = 'position:fixed;left:-100000px;top:0;visibility:hidden;pointer-events:none';
  const card = createCardElement(), body = card.querySelector('.card-body'), scroll = card.querySelector('.card-scroll');
  card.style.cssText='position:relative;min-width:0;max-width:none';
  body.style.setProperty('--leafnote-font-size','15px');
  setCardMetadata(card,note); scratch.append(card); document.body.append(scratch);
  try {
    await renderAnnotationContent(body,note);
    if(!proseLines(body))return 0;
    if(note.assetId){
      const asset=new Image();asset.className='card-asset';
      asset.src='/api/assets/'+encodeURIComponent(note.assetId);scroll.append(asset);
    }
    const assets=[...scroll.querySelectorAll('img')];
    if(assets.length){
      try {await Promise.all(assets.map(image=>image.decode()));} catch {return null;}
    }
    if(body.querySelector('.leafnote-flowchart:not([data-flowchart-state="ready"])'))return null;
    await document.fonts.ready;
    const parentZoom = document.body.currentCSSZoom || 1;
    const setZoom = value => {scratch.style.zoom = String(value / parentZoom);};
    const size = note.cardSize, paper = Math.round(reference.paperWidth), scale = paper/page.width;
    // Keep the left edge in place in either lane. Allow
    // the 12px outside margin in both spread and single-page layouts.
    const x = Math.max(12,note.position?.x ?? 30);
    const maxWidth = (paper - x - 24) / CARD_DISPLAY_SCALE;
    const start = size.width * scale;
    if (maxWidth <= start) return 0;
    const frame = (width,height) => {
      card.style.width = width+'px';
      card.style.height = Math.max(height,getCardMinimumSize(card).height)+'px';
      return {fits:scroll.scrollHeight <= scroll.clientHeight, body:body.offsetHeight};
    };
    const heights = [1,1.5].map(zoom=>{
      setZoom(zoom);
      return {...frame(start,size.height*scale),zoom,lines:proseLines(body)};
    });
    if (heights.every(m=>m.fits)) return 0;
    setZoom(1);

    let upper = 0;
    for (const column of columns) {
      const oldScale=column/page.width;
      const changedWrap=heights.some(current=>{
        if(current.fits || raw.cardSize.width*oldScale<=start)return false;
        setZoom(current.zoom);
        body.classList.toggle('legacy-spacing',raw.cardSize.layoutVersion===2);
        const old=frame(raw.cardSize.width*oldScale,raw.cardSize.height*oldScale);
        const fewerLines=old.fits && proseLines(body)<current.lines;
        body.classList.remove('legacy-spacing');
        return fewerLines;
      });
      if (!changedWrap) continue;
      // Near a line boundary Chromium's fractional border and gutter can
      // differ between densities. Limit the search to the old width + one gutter.
      upper=Math.max(upper,Math.min(maxWidth,raw.cardSize.width*oldScale+8));
    }
    if(legacy && !assets.length && !body.querySelector('.leafnote-flowchart,table')){
      const oldBody=await legacyReadingBody(scratch,raw);
      const css=getComputedStyle(body);
      const paddingY=parseFloat(css.paddingTop)+parseFloat(css.paddingBottom);
      const paddingX=parseFloat(css.paddingLeft)+parseFloat(css.paddingRight);
      for(const col of new Set([paper,...columns])){
        const oldScale=col/page.width, hasOriginal=raw.cardSize.layoutVersion===undefined;
        for(const current of heights){
          if(current.fits)continue;
          setZoom(current.zoom);
          const old=oldBody(raw.cardSize.width*oldScale,hasOriginal?raw.cardSize.height*oldScale:null);
          if(!old.fits || old.lines>=current.lines)continue;
          // Measure the v2 text budget before the v3 paragraph-spacing upgrade.
          frame(raw.cardSize.width*oldScale,raw.cardSize.height*oldScale);
          if(!hasOriginal && old.textHeight>scroll.clientHeight-paddingY)continue;
          frame(start,size.height*scale);
          const lost=old.textWidth-(body.clientWidth-paddingX);
          if(lost>0)upper=Math.max(upper,Math.min(maxWidth,start+lost+1));
        }
      }
    }
    if (!upper) return 0;
    const fits = width => [1,1.5].every(zoom=>{
      setZoom(zoom);
      return frame(width,size.height*scale).fits;
    });
    if (!fits(upper)) return 0;
    let low=Math.floor(start*quarter)+1, high=Math.floor(upper*quarter);
    if (low>high || !fits(high/quarter)) return 0;
    while (low<high) {
      const mid=Math.floor((low+high)/2);
      if (fits(mid/quarter)) high=mid; else low=mid+1;
    }
    return low/quarter/scale;
  } finally { scratch.remove(); }
}

// Only called for a set of verified, exact input versions. The disk baseline
// on session.doc is deliberately never changed here (optimistic concurrency).
export function applyWidthRepairs(session, decisions, onChanged) {
  if (!decisions.size) return;
  const patch = note => {
    const matches=note && decisions.get(note.id);
    if (!matches || !eligible(note)) return note;
    const width=matches.get(signature(note));
    return width>note.cardSize.width ? {...note,cardSize:{...note.cardSize,width}} : note;
  };
  if(session.savedAiHistory===session.doc.aiHistory)session.savedAiHistory=structuredClone(session.savedAiHistory);
  let baseline=updateAiCardLayout(session.savedAiHistory,patch);
  session.savedNotes=session.savedNotes.map(n=>{const next=patch(n); if(next!==n)baseline=true;return next;});
  updateAiCardLayout(session.aiHistory,patch);
  session.history.updateCardLayout(patch);
  for(const note of session.notes){
    const next=patch(note);
    if(next!==note){note.cardSize=next.cardSize;onChanged(note);}
  }
  if(baseline)session.needsUpgrade=true;
  return baseline;
}

const idle = () => new Promise(resolve=>window.requestIdleCallback(resolve,{timeout:90}));

export function createWidthRepair(session,{cache,active,blocked,busyIds,currentPage,reference,apply,onError}) {
  let persisted, running, finished=false, urgent=false, disposed=false, retryTimer;
  async function run() {
    if(!urgent&&(!active()||blocked()))return;
    if(!persisted)persisted=await cache({});
    const ref=reference(), doc=session.doc;
    const rawById=new Map();
    const rawKey=n=>JSON.stringify([n.cardSize.width,n.updatedAt,n.commentHtml,n.commentSource]);
    for(const n of records(doc.annotations||[],doc.aiHistory)) if(eligible(n)){
      if(!rawById.has(n.id))rawById.set(n.id,new Map());
      const variants=rawById.get(n.id),key=rawKey(n),prior=variants.get(key);
      if(prior===undefined)variants.set(key,n);
      else if(prior && prior.cardSize.height!==n.cardSize.height)variants.set(key,null);
    }
    const inputs=new Map();
    for(const n of [...records(session.notes,session.aiHistory),...records(session.savedNotes,session.savedAiHistory)]){
      if(!eligible(n))continue;
      const date=Date.parse(n.updatedAt||n.createdAt);
      if(!Number.isFinite(date)||date>=persisted.openedAt)continue;
      const key=signature(n);
      if(!inputs.has(key))inputs.set(key,{...n,cardSize:{...n.cardSize},position:n.position&&{...n.position}});
    }
    const decisions=new Map(),writes={};
    const pageAtStart=currentPage();
    const items=[...inputs].sort((a,b)=>Math.abs(cardPageIndex(a[1])-pageAtStart)-Math.abs(cardPageIndex(b[1])-pageAtStart));
    let reachedOtherPages=false, deferred=false;
    const publish=()=>{
      for(const id of busyIds())if(decisions.delete(id))deferred=true;
      apply(decisions);
      decisions.clear();
    };
    let lastYield=-Infinity, interrupted=false;
    for(const [key,n] of items){
      if(disposed || !urgent && (!active() || blocked())) {interrupted=true;break;}
      if(performance.now()-lastYield>=5){await (urgent ? new Promise(r=>setTimeout(r,0)) : idle());lastYield=performance.now();}
      if(!reachedOtherPages && cardPageIndex(n)!==pageAtStart){
        reachedOtherPages=true;
        if((urgent||active())&&!blocked())publish();
      }
      const page=doc.pages[cardPageIndex(n)]; if(!page)continue;
      const origin=rawById.get(n.id)?.get(rawKey(n));
      const raw=origin && (origin.cardSize.layoutVersion!==n.cardSize.layoutVersion || origin.cardSize.height===n.cardSize.height)
        ? origin : n;
      const hash=await digest(JSON.stringify([1,ref.paperWidth,ref.minimapPageWidth,page.width,raw.cardSize,key]));
      let width=persisted.entries[hash];
      if(width===undefined){
        width=await measureWidthRepair(n,raw,page,ref);
        if(width===null)continue;
        persisted.entries[hash]=width;writes[hash]=width;
      }
      if(width>0){
        if(!decisions.has(n.id))decisions.set(n.id,new Map());
        decisions.get(n.id).set(key,width);
      }
    }
    // Inputs can change during idle yields. apply rechecks every fingerprint.
    if(disposed)return;
    const paused=interrupted || !urgent&&(!active()||blocked());
    if(!paused){
      publish();
      finished=!deferred;
    }
    const entries=Object.entries(writes);
    for(let i=0;i<entries.length;i+=256)await cache(Object.fromEntries(entries.slice(i,i+256)));
  }
  function start(force=false) {
    if(disposed||finished)return Promise.resolve();
    if(force)urgent=true;
    if(!running)running=run().catch(error=>{finished=true;onError(error);}).finally(()=>{
      running=null;urgent=false;
      if(!finished&&!disposed&&active())retryTimer=setTimeout(()=>start(),220);
    });
    return running;
  }
  return {start,dispose(){disposed=true;clearTimeout(retryTimer);}};
}

