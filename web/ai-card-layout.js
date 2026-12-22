import {cardPageIndex} from './annotation-links.js';
import {renderAnnotationContent,hasAnnotationContent} from './annotation-editor.js';
import {cardDisplayScale,cardZoomLevel,withCardZoom,CARD_TEXT_SIZE,createCardElement,setCardMetadata,getCardMinimumSize,maxCardLayoutWidth} from './card-dom.js';
import {measureCardFit,measureFittedCardHeight} from './card-autofit.js';
import {measurePositionLink} from './position-links.js';
import {readingLaneMetrics} from './page-layout.js';
import {BOARD_SIDE_MARGIN} from './board-geometry.js';

function awaitLayout(promise,deadline) {
  const remaining=deadline-performance.now();
  if(remaining<=0)throw new Error('AI 批注内容排版超时。');
  let timer;
  return Promise.race([promise,new Promise((_,reject)=>{
    timer=setTimeout(()=>reject(new Error('AI 批注内容排版超时。')),remaining);
  })]).finally(()=>clearTimeout(timer));
}

// Only a scratch reading card is mounted. No page, editor, history, scroll
// position, or active document is touched while sizing a background session.
export async function measureAiCardPlacements(doc,notes,viewportWidth,view={},options={}) {
  if(!Number.isFinite(viewportWidth)||viewportWidth<=0)throw new Error('无法测量批注区宽度。');
  const explicit=options.widthPercent;
  if(explicit!=null && (!Number.isFinite(explicit)||explicit<=0||explicit>100)){
    throw new Error('批注宽度百分比须大于 0 且不超过 100。');
  }
  const result=structuredClone(notes);
  const {slot:lane,modeScale}=readingLaneMetrics(viewportWidth,view);
  const reference=Math.round(viewportWidth/2);
  const mode=view.translation?.mode==='side'?lane/reference:modeScale;
  const scratch=document.createElement('div');
  scratch.className='bookx-card-measure';scratch.inert=true;scratch.setAttribute('aria-hidden','true');
  scratch.style.cssText='position:fixed;left:-100000px;top:0;visibility:hidden;pointer-events:none';
  let card,body;
  document.body.append(scratch);
  const deadline=performance.now()+12000;
  try{
    for(const note of result){
      if(note.cardSize&&!options.fit&&explicit==null||note.type!=='link'&&!hasAnnotationContent(note))continue;
      const page=doc.pages[cardPageIndex(note)];
      if(!page)throw new Error('待排版的批注缺少对应 PDF 页面。');
      const referenceScale=reference/page.width;
      if(note.type==='link'){
        if(options.fit){
          const size=measurePositionLink(note,scratch,options.outline||[],{fontSize:CARD_TEXT_SIZE/referenceScale,points:page.width},
            {...options.link,width:options.fit==='height'?note.cardSize.width:undefined});
          if(options.fit!=='height'){
            note.cardSize.width=size.width;
            note.position.x=Math.max(0,Math.min(note.position.x,page.width-size.width));
          }
          if(options.fit!=='width')note.cardSize.height=size.height;
        }
        continue;
      }
      const renderScale=mode*cardDisplayScale(note),maxWidth=maxCardLayoutWidth(lane,renderScale);
      if(!card){
        card=createCardElement();
        card.style.cssText='position:relative;max-width:none;min-width:0;height:auto';
        body=card.querySelector('.card-body');
        body.style.setProperty('--leafnote-font-size','15px');
        scratch.append(card);
      }
      card.style.width=maxWidth+'px';setCardMetadata(card,note);
      await awaitLayout(renderAnnotationContent(body,note),deadline);
      const minimum=getCardMinimumSize(card);
      if(options.fit&&note.cardSize){
        card.style.width=Math.min(maxWidth,Math.max(minimum.width,note.cardSize.width*referenceScale))+'px';
        card.style.height=note.cardSize.height*referenceScale+'px';
        const horizontal=options.fit!=='height',vertical=options.fit!=='width';
        const fit=measureCardFit(card,{horizontal,vertical,minWidth:minimum.width,minHeight:minimum.height,maxWidth});
        if(horizontal)note.cardSize.width=fit.width/referenceScale;
        if(vertical)note.cardSize.height=fit.height/referenceScale;
        // Explicit fitting stores its measured box, including the vertical allowance.
        note.cardSize.layoutVersion=3;note.cardSize.autoHeight=false;
        card.style.height='auto';
        continue;
      }
      const wideBlocks=[...body.querySelectorAll('.table-scroll,.leafnote-flowchart')];
      const candidates=explicit!=null ? [explicit] : wideBlocks.length ? [40,50,60,70,80,100] : [40,50,60,70,80];
      for(const percent of candidates){
        card.style.width=Math.min(maxWidth,Math.max(minimum.width,maxWidth*percent/100))+'px';
        const line=parseFloat(getComputedStyle(body).lineHeight)||23;
        if(body.scrollHeight<=line*12+1 && wideBlocks.every(el=>el.scrollWidth<=el.clientWidth+1))break;
      }
      const width=parseFloat(getComputedStyle(card).width);
      const height=measureFittedCardHeight(card,minimum.height);
      note.cardSize=withCardZoom({width:width/referenceScale,height:height/referenceScale,autoHeight:true,layoutVersion:3},cardZoomLevel(note));
      // Measuring content must not move an explicitly placed card.
      note.position??={
        x:Math.max(BOARD_SIDE_MARGIN/mode,Math.min((lane-width*renderScale-BOARD_SIDE_MARGIN)/mode,30)),
        y:(note.rects?.[0]?.[1]??0)*page.height
      };
    }
  } finally {scratch.remove();}
  return result;
}
