import {readingBounds} from './view-rotation.js';
import {cardPageIndex,hasCardQuote} from './annotation-links.js';
import {renderAnnotationContent} from './annotation-editor.js';
import {CARD_DISPLAY_SCALE,maxCardLayoutWidth,createCardElement,cardDateLabel,setCardMetadata,getCardMinimumSize,proseLines} from './card-dom.js';

// Frozen v0.5.30 geometry, isolated from current card selectors in a shadow root.
// In particular, wrapping depends on all six old header children and their fonts,
// gaps and button sizes. A fixed header-height subtraction loses narrow-card rows.
const legacyGeometry = `
:host{font:13px Inter,"Segoe UI","Microsoft YaHei",sans-serif;font-synthesis:none;letter-spacing:normal}
*{box-sizing:border-box}[hidden]{display:none!important}button{font:inherit;border:0;background:transparent}
.note-card{display:flex;flex-direction:column;min-width:0;padding:0;border:1px solid transparent;border-left-width:4px;text-align:left}
.card-header{display:flex;flex:none;flex-wrap:wrap;min-width:0;align-items:center;gap:7px;padding:10px 11px 7px;font-size:10px;letter-spacing:.4px}
svg.icon{display:inline-block;vertical-align:middle;flex:none;width:18px;height:18px}
.card-header>.icon{width:13px;height:13px}
.card-type{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.card-date{flex:none;white-space:nowrap;font-size:9px;font-variant-numeric:tabular-nums}
.card-header button{padding:2px 4px;border-radius:4px;font-size:10px}
.icon-button{display:inline-flex;align-items:center;justify-content:center;min-width:23px;min-height:22px}
.icon-button svg{width:13px;height:13px}
.card-scroll{flex:1;min-height:0;min-width:0;overflow-y:auto;overflow-x:hidden}
.card-quote{overflow:hidden;white-space:nowrap;text-overflow:ellipsis;overflow-wrap:normal;font-size:10px;line-height:1.3;margin:1px 13px 4px;padding:1px 0 1px 7px;border-left:2px solid transparent}
.card-body{padding:0 13px 9px;font-size:13px;line-height:1.8;min-width:0}
`;
const emptyIcon='<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"></svg>';

function createLegacyCard(root) {
  const style=document.createElement('style');style.textContent=legacyGeometry;root.append(style);
  const card=document.createElement('article');card.className='note-card';
  card.innerHTML=`<div class="card-header">${emptyIcon}<span class="card-type"></span><span class="card-date"></span><button class="card-page"></button><button class="icon-button">${emptyIcon}</button><button class="icon-button">${emptyIcon}</button></div><div class="card-scroll"><blockquote class="card-quote"></blockquote><div class="card-body"></div></div>`;
  root.append(card);return card;
}

// The v2 conversion preserved the old text-height budget, but the new drag
// strip and reserved scrollbar consumed some of the old text width.
export async function legacyReadingBody(host,note) {
  const wrapper=document.createElement('div');
  host.append(wrapper);
  const card=createLegacyCard(wrapper.attachShadow({mode:'open'}));
  fillLegacy(card,note);
  const body=card.querySelector('.card-body'),scroll=card.querySelector('.card-scroll');
  body.style.setProperty('--leafnote-font-size','15px');
  await renderAnnotationContent(body,note);
  return (width,originalHeight)=>{
    card.style.width=width+'px';
    card.style.height=originalHeight==null?'auto':originalHeight+'px';
    const css=getComputedStyle(body);
    return {lines:proseLines(body),textHeight:body.offsetHeight-parseFloat(css.paddingTop)-parseFloat(css.paddingBottom),
      textWidth:body.clientWidth-parseFloat(css.paddingLeft)-parseFloat(css.paddingRight),
      fits:originalHeight==null || scroll.scrollHeight<=scroll.clientHeight};
  };
}

function fillLegacy(card,note) {
  card.querySelector('.card-type').textContent=({highlight:'文',region:'区域批注',ink:'手绘笔记',image:'图片批注',text:'无源批注'}[note.type]||'批注');
  card.querySelector('.card-date').textContent=cardDateLabel(note);
  card.querySelector('.card-page').textContent=`P. ${note.pageIndex+1}`;
  const quote=card.querySelector('.card-quote');quote.textContent=note.quote||'';quote.hidden=!hasCardQuote(note);
}

// Measure the body's top inset and bottom padding/borders, not the card's
// natural height: the compact side strip has an independent intrinsic height.
// That strip must not reduce the retained body budget on a tall fixed card.
function chromeHeight(card) {
  const body=card.querySelector('.card-body');body.replaceChildren();
  body.style.cssText+=';height:0!important;min-height:0!important;box-sizing:content-box!important';
  card.style.setProperty('min-height','0','important');
  const rect=readingBounds(card),baseWidth=parseFloat(getComputedStyle(card).width);
  const screenScale=rect.width/baseWidth;
  let height=(readingBounds(body).top-rect.top)/screenScale;
  const bodyStyle=getComputedStyle(body);height+=parseFloat(bodyStyle.paddingTop)||0;
  for(let element=body;element;element=element.parentElement){
    const css=getComputedStyle(element);
    height+=(parseFloat(css.paddingBottom)||0)+(parseFloat(css.borderBottomWidth)||0);
    if(element===card)break;
  }
  return height;
}

function ancestorZoom(element) {
  let zoom=1;
  for(;element;element=element.parentElement){
    const value=getComputedStyle(element).zoom,number=parseFloat(value);
    if(Number.isFinite(number)&&number>0)zoom*=value.endsWith('%')?number/100:number;
  }
  return zoom;
}

/**
 * Synchronously return {notes,migrated}, without changing the input array or any
 * input record. Only changed records/cardSize objects are copied. Call before
 * capturing the saved baseline, and retain raw disk notes separately for uncertain
 * save reconciliation. No persistence, PDF rendering or history entry occurs here.
 * Auto-height sizes need only the marker; fixed sizes retain their body budget.
 */
function migrateLegacyChrome(notes,doc,viewportWidth) {
  if(!Number.isFinite(viewportWidth)||viewportWidth<=0)return {notes,migrated:false};
  let scratch,legacyHost,legacy,compact;
  let migrated=false;
  try {
    const result=notes.map(note=>{
      const size=note.cardSize;
      if(note.type==='link'||!size||size.layoutVersion!==undefined)return note;
      const page=doc.pages[cardPageIndex(note)],scale=viewportWidth/2/page?.width;
      if(!Number.isFinite(scale)||scale<=0||!Number.isFinite(size.width)||size.width<=0||!Number.isFinite(size.height)||size.height<=0)return note;
      let height=size.height;
      if(!size.autoHeight) {
        if(!scratch) {
          scratch=document.createElement('div');scratch.className='bookx-card-measure';
          scratch.style.cssText='position:fixed;left:-100000px;top:0;visibility:hidden;pointer-events:none;';
          // CSS zoom also rounds thin borders and normal line heights. Cancel it
          // while measuring so minimums and wrapped rows use the same base layout.
          scratch.style.zoom=String(1/ancestorZoom(document.body));
          legacyHost=document.createElement('div');legacy=createLegacyCard(legacyHost.attachShadow({mode:'open'}));
          // Only typography is needed. Rendering bodies would unnecessarily start
          // asynchronous flowcharts and images for every legacy note on open.
          const typography=document.createElement('style');typography.textContent=globalThis.LeafRichText.styles;
          compact=createCardElement();compact.querySelector('.card-body').classList.add('leafnote-richtext');
          scratch.append(typography,legacyHost,compact);document.body.append(scratch);
        }
        const width=size.width*scale;
        legacy.style.width=`${width}px`;fillLegacy(legacy,note);
        compact.style.cssText=`position:relative!important;width:${width}px;max-width:none;min-width:0;height:auto;`;
        const body=compact.querySelector('.card-body');body.style.cssText='--leafnote-font-size:15px';
        setCardMetadata(compact,note);
        const minimum=getCardMinimumSize(compact).height;
        const oldChrome=chromeHeight(legacy),newChrome=chromeHeight(compact);
        height=Math.max(minimum/scale,height-(oldChrome-newChrome)/scale);
      }
      migrated=true;
      return {...note,cardSize:{...size,height,layoutVersion:2}};
    });
    return {notes:migrated?result:notes,migrated};
  } finally {scratch?.remove();}
}

  
// Measure the old and current body at the same width. A manually scrollable
// frame retains its viewport; fitting frames retain their intentional slack.
export async function migrateReadingCardSizes(notes,doc,viewportWidth,history=doc.aiHistory,signal){
  if(!(viewportWidth>0))return {notes,aiHistory:history,migrated:false};
  const snapshots=[];
  for(const batch of history?.batches||[])for(const change of batch.changes){
    if(change.before)snapshots.push(change.before);
    if(change.after)snapshots.push(change.after);
  }
  const legacy=migrateLegacyChrome([...notes,...snapshots],doc,viewportWidth);
  let scratch,card,body,scroller,migrated=legacy.migrated;
  const cache=new Map();
  async function upgrade(note){
    const size=note.cardSize, page=doc.pages[cardPageIndex(note)];
    if(note.type==='link'||size?.layoutVersion!==2||!page?.width)return note;
    migrated=true;
    let height=size.height;
    if(size.autoHeight===false && /<(?:p|div|blockquote|[ou]l|h[1-6])(?:\s|>)/i.test(note.commentHtml||'')){
      const key=JSON.stringify([page.width,size.width,height,note.commentHtml]);
      if(cache.has(key))height=cache.get(key);
      else {
        if(!scratch){
          scratch=document.createElement('div');scratch.className='bookx-card-measure';
          scratch.style.cssText='position:fixed;left:-100000px;top:0;visibility:hidden;pointer-events:none';
          scratch.style.zoom=String(1/ancestorZoom(document.body));
          card=createCardElement();scratch.append(card);document.body.append(scratch);
          body=card.querySelector('.card-body');scroller=card.querySelector('.card-scroll');
          body.classList.add('leafnote-richtext');body.style.setProperty('--leafnote-font-size','15px');
        }
        const scale=viewportWidth/2/page.width;
        const width=Math.min(maxCardLayoutWidth(viewportWidth/2,CARD_DISPLAY_SCALE),size.width*scale);
        card.style.cssText=`position:relative;width:${width}px;max-width:none;min-width:0;height:${height*scale}px`;
        setCardMetadata(card,note);body.classList.add('legacy-spacing');
        // The reading renderer also restores a diagram's intrinsic size before comparing heights.
        await renderAnnotationContent(body,note);
        signal?.throwIfAborted();
        if(scroller.scrollHeight<=scroller.clientHeight+1){
          const old=body.offsetHeight;body.classList.remove('legacy-spacing');
          height=Math.max(getCardMinimumSize(card).height/scale,height+(body.offsetHeight-old)/scale);
        }
        cache.set(key,height);
      }
    }
    return {...note,cardSize:{...size,height,layoutVersion:3}};
  }
  try {
    const result=[];
    for(const note of legacy.notes){
      result.push(note.type!=='link' && note.cardSize?.layoutVersion===2 ? await upgrade(note) : note);
    }
    let i=notes.length,aiHistory=history;
    if(migrated && snapshots.length){
      aiHistory={...history,batches:history.batches.map(batch=>({...batch,changes:batch.changes.map(change=>({...change,
        before:change.before?result[i++]:change.before,after:change.after?result[i++]:change.after}))}))};
    }
    return {notes:migrated?result.slice(0,notes.length):notes,aiHistory,migrated};
  } finally {scratch?.remove();}
}
