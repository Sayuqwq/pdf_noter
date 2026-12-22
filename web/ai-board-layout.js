import {cardPageIndex,hasAnnotationContent} from './annotation-links.js';
import {BOARD_SIDE_MARGIN} from './board-geometry.js';
import {cardDisplayScale,CARD_DISPLAY_SCALE,CARD_TEXT_SIZE,maxCardLayoutWidth} from './card-dom.js';
import {layoutReference} from './layout-reference.js';
import {linkDisplayHeight} from './link-position.js';
import {readingLaneMetrics} from './page-layout.js';

// Positions are relative to an anchor page, but the notes board is continuous.
// Compare objects in the requested page's PDF points, independent of zoom/DPI.
export function aiBoardLayout(session,index,{offset,limit,changes,viewportWidth,liveSize,minimum}) {
  const {pages}=session.doc,view=session.viewState||{};
  const viewport=viewportWidth??2*layoutReference(view).paperWidth;
  const reference=Math.round(viewport/2);
  const {paired,slot:lane}=readingLaneMetrics(viewport,view);
  const stride=paired?2:1,cover=paired&&view.coverSingle?1:0;
  // The reader rounds the PDF column before it splits a spread. The board stays fractional.
  const slot=view.translation?.mode==='side'?lane:reference/stride;
  const tops=new Float64Array(pages.length);
  let top=0;
  for(let start=-cover;start<pages.length;start+=stride){
    let height=0;
    for(let i=Math.max(0,start);i<Math.min(pages.length,start+stride);i++){
      tops[i]=top;
      height=Math.max(height,slot*pages[i].height/pages[i].width);
    }
    top+=height;
  }
  const page=pages[index],scale=slot/page.width;
  const layout={page:index+1,units:'PDF points',width:page.width,height:page.height,
    insetX:BOARD_SIDE_MARGIN/scale,cardXPerPoint:reference/page.width,cardSizeScale:CARD_DISPLAY_SCALE};
  const boxes=[];
  function add(note,part,i,x,y,width,height,estimated=false){
    const bounds={x:x/scale,y:(tops[i]-tops[index]+y)/scale,width:width/scale,height:height/scale};
    if(bounds.y>=page.height||bounds.y+bounds.height<=0)return;
    boxes.push({id:note.id,part,ai:!!note.ai,sourcePage:note.pageIndex+1,anchorPage:i+1,bounds,
      ...(part==='card'&&note.cardSize?.zoomLevel?{cardSizeScale:cardDisplayScale(note)}:{}),
      ...(estimated?{estimated:true}:{}),...(changes?.has(note.id)?{staged:true}:{})});
  }
  for(const note of session.notes){
    if(note.type==='image'&&note.surface==='notes'&&(note.pageIndex-index)%stride===0){
      const i=note.pageIndex,[x,y,w,h]=note.rects[0],height=slot*pages[i].height/pages[i].width;
      const width=Math.min(lane,w*slot);
      const left=Math.max(0,Math.min((lane-slot)/2+x*slot,lane-width));
      add(note,'image',i,left,y*height,width,h*height*width/(w*slot));
    }
    const i=cardPageIndex(note),link=note.type==='link';
    if((i-index)%stride!==0)continue;
    const points=pages[i],unit=slot/points.width;
    const y=(note.position?.y??(note.rects?.[0]?.[1]||.1)*points.height)*unit;
    if(tops[i]+y>=tops[index]+page.height*scale||(!link&&!hasAnnotationContent(note)))continue;
    const measured=!link&&!changes?.has(note.id)&&liveSize?.(note);
    const size=measured||note.cardSize;
    const factor=link?unit:unit*cardDisplayScale(note);
    const display=slot/reference*cardDisplayScale(note);
    const minWidth=link?0:(minimum?.width??0)*display;
    const width=Math.min(maxCardLayoutWidth(lane,factor)*factor,Math.max(minWidth,size?size.width*factor:slot*.4));
    const height=link?linkDisplayHeight(note,CARD_TEXT_SIZE*points.width/reference)*unit:
      Math.max((minimum?.height??0)*display,size?size.height*factor:Math.min(100,points.height)*unit);
    const x=(note.position?.x??30)*(link?unit:slot/reference);
    add(note,link?'link':'card',i,Math.max(BOARD_SIDE_MARGIN,Math.min(x,lane-width-BOARD_SIDE_MARGIN)),
      y,width,height,!measured&&(!size||!!size.autoHeight));
  }
  const notes=boxes.slice(offset,offset+limit);
  // Hints only. A later stage can move a draft without changing a human note.
  for(const box of notes){
    if(!box.staged)continue;
    const a=box.bounds;
    box.overlaps=[];
    for(const other of boxes){
      const b=other.bounds;
      if(box!==other&&a.x<b.x+b.width&&b.x<a.x+a.width&&a.y<b.y+b.height&&b.y<a.y+a.height)
        box.overlaps.push({id:other.id,part:other.part});
      if(box.overlaps.length===8)break;
    }
  }
  return {layout,total:boxes.length,offset,nextOffset:offset+notes.length<boxes.length?offset+notes.length:null,notes};
}
