import {currentOutlineSection} from './outline-position.js';

/** A viewport anchor is page-relative, never a saved screen pixel or click Y. */
export function captureTopAnchor({pages,viewport,stage,unit=1,side=null}) {
  let best=Infinity, result=null;
  for(const [index,page] of pages.entries()) {
    if(side!==null && page.side!==side)continue;
    const b=page.layoutBox;if(!b || !(b.height>0))continue;
    const top=stage.top+b.top*unit,bottom=top+b.height*unit;
    const distance=Math.max(top-viewport.top,viewport.top-bottom,0);
    if(distance<best || (distance===best && top===viewport.top && result?.y!==0)){best=distance;result={pageIndex:page.index??index,y:(viewport.top-top)/(b.height*unit)};}
  }
  return result;
}

export function positionLinkTitle(target,outline=[]) {
  const section=currentOutlineSection(outline,target.pageIndex,target.y);
  return section?`${section.title?.trim() || '未命名章节'} +${target.pageIndex-section.pageIndex}p`:`第 ${target.pageIndex+1} 页`;
}

export function positionLinkScroll(target,page,viewport,scroll,ratio=1) {
  const horizontal=page.width>viewport.width?(page.left<viewport.right&&page.right>viewport.left?0:page.left-viewport.left):
    page.left<viewport.left?page.left-viewport.left:page.right>viewport.right?page.right-viewport.right:0;
  return {left:scroll.left+horizontal/ratio,
    top:scroll.top+(page.top+page.height*target.y-viewport.top)/ratio};
}

export const linkHasDescription=note=>!!note.description?.trim();
// These stored heights identify auto-fit links, including links created before v0.8.5.
export const linkCompactHeight=note=>linkHasDescription(note)?34:19;
const isCompactHeight=(note,height)=>height===linkCompactHeight(note)||height===(linkHasDescription(note)?44:28);
// These four historical values request compact rendering. A measured height
// can coincide with one of them; retain the same CSS size after save/reopen.
export const explicitLinkHeight=(note,height)=>isCompactHeight(note,height)?height+height*Number.EPSILON:height;
// The left column stacks a .875em icon and a .75em page number.
export function linkMinimumHeight(note,fontSize) {
  const textHeight=Math.ceil(fontSize*1.25)*(linkHasDescription(note)?2:1);
  return 4+Math.max(textHeight,Math.ceil(fontSize*1.625));
}
export function linkDisplayHeight(note,fontSize) {
  const saved=note.cardSize.height, minimum=linkMinimumHeight(note,fontSize);
  return isCompactHeight(note,saved) ? minimum : Math.max(minimum,saved);
}

/** Eight-sided resizing in source-page points; no negative size or lane escape. */
export function resizeLinkBox(start,direction,dx,dy,laneWidth,minHeight) {
  const minimum=Math.min(56,laneWidth);let {x,y,width,height}=start;
  if(direction.includes('e'))width=Math.max(minimum,Math.min(laneWidth-x,start.width+dx));
  if(direction.includes('w')){x=Math.max(0,Math.min(start.x+start.width-minimum,start.x+dx));width=start.x+start.width-x;}
  if(direction.includes('s'))height=Math.max(minHeight,Math.min(1e6,start.height+dy));
  if(direction.includes('n')){y=Math.max(0,Math.min(start.y+start.height-minHeight,start.y+dy));height=start.y+start.height-y;}
  return {x,y,width,height};
}
