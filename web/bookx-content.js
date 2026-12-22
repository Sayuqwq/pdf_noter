import {cardPageIndex,hasCardQuote} from './annotation-links.js';
import {hasAnnotationContent, renderAnnotationContent} from './annotation-editor.js';
import {CARD_DISPLAY_SCALE,maxCardLayoutWidth,createCardElement,setCardMetadata,getCardMinimumSize} from './card-dom.js';
import {readingLaneMetrics} from './page-layout.js';
import {measureFittedCardHeight} from './card-autofit.js';

// Imported HTML takes exactly the same sanitization route as the editor.
export function normalizeBookxNotes(notes) {
  return notes.map(input=>{
    const note=structuredClone(input);
    if(!note.comment&&!note.commentHtml&&!note.commentSource)return {...note,comment:'',commentHtml:'',commentSource:''};
    const source=document.createElement('div');
    globalThis.LeafMarkdown.validate(note);
    globalThis.LeafMarkdown.source(source,note);
    const raw=globalThis.LeafMarkdown.strip(source),rendered=globalThis.LeafMarkdown.render(raw);
    Object.assign(note,globalThis.LeafMarkdown.validate({comment:globalThis.LeafRichText.text(rendered),
      commentHtml:globalThis.LeafRichText.html(rendered),commentSource:globalThis.LeafRichText.html(raw)}));
    return note;
  });
}

/** Measure once in a scratch card, never mount a second PDF reader. */
export async function placeBookxCards(doc, incoming, existing, viewportWidth, view={}) {
  if(!Number.isFinite(viewportWidth)||viewportWidth<=0)throw new Error('无法测量批注区宽度，本次迁移尚未加入；请恢复窗口后重试。');
  const {paired,slot,modeScale}=readingLaneMetrics(viewportWidth,view);
  const scales=doc.pages.map(p=>slot/p.width), referenceScales=doc.pages.map(p=>viewportWidth/2/p.width);
  const renderScale=modeScale*CARD_DISPLAY_SCALE;
  const maxWidth=maxCardLayoutWidth(slot,renderScale);
  const rows=[],locations=[];
  doc.pages.forEach((p,i)=>{const offset=i+(paired&&view.coverSingle?1:0),row=paired?Math.floor(offset/2):i;
    (rows[row]||={pages:[],height:0}).pages.push(i);rows[row].height=Math.max(rows[row].height,p.height*scales[i]);
    locations[i]={row,side:paired?offset%2:1};});
  let top=0;for(const row of rows){row.top=top;top+=row.height;}
  const scratch=document.createElement('div');scratch.className='bookx-card-measure';scratch.style.cssText='position:fixed;left:-10000px;top:0;visibility:hidden;pointer-events:none;';
  const card=createCardElement();
  card.style.cssText='position:relative;max-width:none;min-width:0;height:auto';
  card.querySelector('.card-body').style.setProperty('--leafnote-font-size','15px');scratch.append(card);document.body.append(scratch);
  const occupied=[[],[]];
  function measure(note) {
    const referenceScale=referenceScales[cardPageIndex(note)];
    setCardMetadata(card,note);
    renderAnnotationContent(card.querySelector('.card-body'),note);
    const minimum=getCardMinimumSize(card);
    if(note.cardSize){card.style.width=`${Math.min(maxWidth,Math.max(minimum.width,note.cardSize.width*referenceScale))}px`;}
    else for(const fraction of [.4,.5,.6,.7,.8]){
      card.style.width=`${Math.min(maxWidth,doc.pages[cardPageIndex(note)].width*referenceScale*fraction)}px`;
      const body=card.querySelector('.card-body'),line=parseFloat(getComputedStyle(body).lineHeight)||23;
      if(body.scrollHeight<=line*12+1||fraction===.8)break;
    }
    const height=note.cardSize?.autoHeight===false ? Math.max(minimum.height,note.cardSize.height*referenceScale) : measureFittedCardHeight(card,minimum.height);
    return {width:card.offsetWidth*renderScale,height:height*renderScale};
  }
  function reserve(note,size){const loc=locations[cardPageIndex(note)],page=doc.pages[cardPageIndex(note)];
    const y=rows[loc.row].top+(note.position?.y??(note.rects?.[0]?.[1]||0)*page.height)*scales[cardPageIndex(note)];
    occupied[loc.side].push({top:y,bottom:y+size.height});return {loc,y};}
  try {
    for(const note of existing){if(hasAnnotationContent(note))reserve(note,measure(note));}
    let count=0;
    const sorted=incoming.filter(hasAnnotationContent).sort((a,b)=>a.pageIndex-b.pageIndex||(a.position?.y||0)-(b.position?.y||0)||a.id.localeCompare(b.id));
    for(const note of sorted){
      const scale=scales[cardPageIndex(note)],size=measure(note),loc=locations[cardPageIndex(note)],list=occupied[loc.side];
      let y=rows[loc.row].top+Math.max(0,note.position?.y||0)*scale;
      for(const item of [...list].sort((a,b)=>a.top-b.top))if(y<item.bottom+16&&y+size.height+16>item.top)y=item.bottom+16;
      note.position={x:30,y:(y-rows[loc.row].top)/scale};
      const sizeScale=scale*CARD_DISPLAY_SCALE;
      note.cardSize={width:size.width/sizeScale,height:size.height/sizeScale,autoHeight:true,layoutVersion:3};
      reserve(note,size);
      if(++count%30===0)await new Promise(resolve=>setTimeout(resolve,0));
    }
  } finally {scratch.remove();}
}
