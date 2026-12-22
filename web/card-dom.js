import {localizeCanvasLabel} from './ui-language.js';
import {hasCardQuote} from './annotation-links.js';
import {BOARD_SIDE_MARGIN} from './board-geometry.js';

// Saved card dimensions and rich contents use the original 15 px layout grid.
export const CARD_TEXT_SIZE = 12;
export const CARD_DISPLAY_SCALE = CARD_TEXT_SIZE / 15;
export const CARD_DISPLAY_VERSION = 2;
// Zoom never changes the stored, untransformed card dimensions or its anchor.
export const CARD_ZOOM_PERCENT = Object.freeze([60,80,100,120,140]);
export const DEFAULT_CARD_ZOOM = 3;
export function cardZoomLevel(note) {
  const level=note?.cardSize?.zoomLevel;
  return Number.isInteger(level)&&level>=1&&level<=CARD_ZOOM_PERCENT.length?level:DEFAULT_CARD_ZOOM;
}
export function cardDisplayScale(note,level=cardZoomLevel(note)) {
  return CARD_DISPLAY_SCALE*(CARD_ZOOM_PERCENT[level-1]/100);
}
export function withCardZoom(size,level) {
  const result={...size};
  if(level===DEFAULT_CARD_ZOOM)delete result.zoomLevel;
  else result.zoomLevel=level;
  return result;
}

// Lane width and its two 12 px margins are in board coordinates. The CSS
// width limit is applied before transforming the card into those coordinates.
export function maxCardLayoutWidth(laneWidth,renderScale) {
  return Math.max(1,(laneWidth-2*BOARD_SIDE_MARGIN)/renderScale);
}

// Shared by live cards, imports and offscreen size measurement.
export function createCardElement(icon=()=>'<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"></svg>') {
  const card=document.createElement('article');card.className='note-card';
  card.innerHTML=`<div class="card-drag-strip" tabindex="0" aria-label="拖动批注卡片"><span class="card-type"></span>${icon('grip')}</div><div class="card-content"><div class="card-meta-slot" tabindex="0" aria-label="批注信息"><div class="card-meta"><span class="card-meta-fixed"><button class="card-page" title="定位原文"></button><span class="card-date"></span></span><blockquote class="card-quote"></blockquote></div></div><div class="card-scroll"><div class="card-body"></div></div></div>`;
  return card;
}
export const cardTypeName=type=>({highlight:'文',region:'区',ink:'绘',image:'图',text:'无'}[type]||'文');
export const cardTypeLabel=type=>({highlight:'文字批注',region:'区域批注',ink:'手绘笔记',image:'图片批注',text:'无源批注'}[type]||'批注');
const shortDate = new Intl.DateTimeFormat('zh-CN',{month:'2-digit',day:'2-digit'});
export function cardDateLabel(note,date=new Date(note.updatedAt||note.createdAt)) {
  return Number.isNaN(date.getTime())?'刚刚':shortDate.format(date);
}
export function setCardMetadata(card,note) {
  card.classList.toggle('ai-note',note.ai===true);
  const type=card.querySelector('.card-type');type.textContent=cardTypeName(note.type);type.title=cardTypeLabel(note.type);
  const page=card.querySelector('.card-page');page.textContent=`P. ${note.pageIndex+1}`;page.disabled=note.type==='text';
  page.title=page.disabled?`创建于第 ${note.pageIndex+1} 页`:'定位原文';
  const quote=card.querySelector('.card-quote');quote.textContent=note.quote||'';quote.hidden=!hasCardQuote(note);quote.removeAttribute('title');
  const date=card.querySelector('.card-date'),value=new Date(note.updatedAt||note.createdAt);date.textContent=cardDateLabel(note,value);
  for(const element of [type,page,card.querySelector('.card-meta-slot'),card.querySelector('.card-drag-strip')])localizeCanvasLabel(element);
  date.title=Number.isNaN(value.getTime())?'刚刚':value.toLocaleString('zh-CN');
}
export function getCardMinimumSize(card) {
  const css=getComputedStyle(card),body=getComputedStyle(card.querySelector('.card-body'));
  const n=(s,k)=>parseFloat(s[k])||0, font=n(body,'fontSize')||15;
  const line=n(body,'lineHeight')||font*1.8;
  return {width:n(css,'borderLeftWidth')+n(css,'borderRightWidth')+font*1.5+font+8+n(body,'paddingLeft')+n(body,'paddingRight'),
    height:n(css,'borderTopWidth')+n(css,'borderBottomWidth')+(parseFloat(getComputedStyle(card.querySelector('.card-content')).paddingTop)||0)+card.querySelector('.card-meta-slot').offsetHeight+line+n(body,'paddingTop')+n(body,'paddingBottom')};
}
export function updateCardOverflow(card,cropped) {
  const slot=card.querySelector('.card-meta-slot');slot.classList.toggle('meta-cropped',cropped??(slot.clientWidth<84));
}

// Count only soft-wrapped prose fragments. A table, diagram or image can
// change height without a single extra line in the surrounding paragraph.
export function proseLines(body) {
  const walker=body.ownerDocument.createTreeWalker(body,NodeFilter.SHOW_TEXT);
  const range=body.ownerDocument.createRange();
  let lines=0, lastBottom=-Infinity, lastTop=-Infinity;
  for(let n=walker.nextNode();n;n=walker.nextNode()){
    if(!n.textContent.trim()||n.parentElement.closest('table,.leafnote-flowchart,[data-leafnote-flowchart],svg,[hidden]')) continue;
    range.selectNodeContents(n);
    for(const rect of range.getClientRects()){
      if(!rect.width||!rect.height)continue;
      if(Math.min(lastBottom,rect.bottom)-Math.max(lastTop,rect.top)<rect.height*.4){
        lines++;lastTop=rect.top;lastBottom=rect.bottom;
      }else{
        lastTop=Math.min(lastTop,rect.top);lastBottom=Math.max(lastBottom,rect.bottom);
      }
    }
  }
  return lines;
}
