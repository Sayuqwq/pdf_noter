import {pageResourcePath} from './page-layout.js';
import {request} from './request.js';
import {imageUrl} from './image-formats.js';
import {updateInk} from './ink-erasure.js';
import {setUnderlinePattern} from './highlight-renderer.js';

const limit = 4*1024*1024;
export class MinimapPages {
  constructor() {
    this.entries=new Map();
    this.visiblePages=new Set();
    this.bytes=0;
  }
  best(doc,page,width) {
    let best=this.entries.get(thumbnailKey(doc,page,width));
    if(!best){
      for(const item of this.entries.values()){
        if(item.documentId!==doc.id || item.index!==page.index || item.revision!==page.revision)continue;
        // Only reuse pixels of this edition. A refined layout or a larger
        // raster can replace a provisional one after decoding completes.
        if(!best || (item.refined===best.refined ? item.width>best.width : item.refined===!!page.refined))best=item;
      }
    }
    if(best){this.entries.delete(best.key);this.entries.set(best.key,best);}
    return best;
  }
  isVisible(item) {
    return item.image.isConnected && this.visiblePages.has(item.index);
  }
  trim(available, keep) {
    for(const [key,item] of this.entries) {
      if(this.bytes<=Math.min(limit,available))break;
      if(keep?.(item))continue;
      if(this.isVisible(item))this.onVisibleEviction?.();
      this.entries.delete(key);this.bytes-=item.bytes;
      item.image.remove();URL.revokeObjectURL(item.image.src);item.image.removeAttribute('src');
    }
  }
  async load(doc,page,width,signal,available) {
    const revision=page.revision,refined=!!page.refined;
    const cachedThumbnail=this.best(doc,page,width);
    if(cachedThumbnail?.refined===refined && cachedThumbnail.width>=width)return cachedThumbnail;
    const {width:w,height:h}=page.geometry;
    const scale=Math.min(width/w,320/Math.max(w,h),1);
    const cw=Math.max(1,Math.ceil(w*scale)),ch=Math.max(1,Math.ceil(h*scale));
    const key=thumbnailKey(doc,page,width);
    const room=(bytes=cw*ch*4)=>{
      const cap=Math.min(limit,available());
      if(bytes>cap)return false;
      const prefetch=!this.visiblePages.has(page.index);
      this.trim(cap-bytes,item=>prefetch?item.image.isConnected:this.isVisible(item));
      return this.bytes+bytes<=cap;
    };
    if(!room())return null;
    // A resident whole-page tile is already decoded. A partial camera preview
    // cannot stand in for an entire scan, particularly on a page not yet visited.
    const cached=Array.from(page.tiles.values()).find(({rect,img,revision,refined})=>
      revision===page.revision && !!refined===!!page.refined && img.naturalWidth && rect[0]===0 && rect[1]===0 && rect[2]>=.9999 && rect[3]>=.9999);
    let bitmap,url;
    const stale=()=>signal.aborted||page.revision!==revision||!!page.refined!==refined;
    try{
      let blob;
      if(!cached){
        const query=new URLSearchParams({scale:Math.max(.05,scale),x:0,y:0,w,h});
        if(page.refined)query.set('layout','2');
        const response=await request(pageResourcePath(doc.id,page,'tile')+'?'+query,{signal});
        if(!response.ok)throw Error('Thumbnail HTTP '+response.status);
        blob=await response.blob();
        if(stale())return null;
        if(scale<.05)bitmap=await createImageBitmap(blob,{resizeWidth:cw,resizeHeight:ch,resizeQuality:'low'});
      }
      if(cached||bitmap){
        const canvas=new OffscreenCanvas(cw,ch);
        canvas.getContext('2d',{alpha:false}).drawImage(cached?.img||bitmap,0,0,cw,ch);
        blob=await canvas.convertToBlob();
      }
      if(stale())return null;
      // Thumbnails are immutable. Images share the strip's composited layer;
      // an accelerated canvas per visible page also promotes the marks above it.
      const image=new Image();image.alt='';image.draggable=false;image.decoding='async';
      url=URL.createObjectURL(blob);image.src=url;await image.decode();
      const bytes=image.naturalWidth*image.naturalHeight*4+blob.size;
      if(stale()||!room(bytes))return null;
      const item={key,documentId:doc.id,index:page.index,width,revision,refined,image,bytes};
      this.entries.set(key,item);this.bytes+=bytes;
      url=null;
      return item;
    }finally{bitmap?.close();if(url)URL.revokeObjectURL(url);}
  }
}

export const thumbnailKey=(doc,page,width)=>[doc.id,page.index,page.revision||'',page.refined?1:0,width].join(':');
const ns='http://www.w3.org/2000/svg';
function shape(parent,name,attrs={}) {
  const node=document.createElementNS(ns,name);
  for(const [key,value] of Object.entries(attrs))node.setAttribute(key,value);
  parent.append(node);return node;
}

// Paint only the page-local annotations. Ink shares the original erasure mask;
// normalized rectangles use the same rotated page coordinates as the reader.
export function pageMarks(page,notes) {
  if(!notes?.length)return null;
  const {width,height}=page.geometry, svg=document.createElementNS(ns,'svg');
  svg.setAttribute('viewBox',`0 0 ${width} ${height}`);svg.setAttribute('aria-hidden','true');
  for(const note of notes){
    const color=note.color||'#83c5a8';
    if(note.type==='ink'){
      updateInk(shape(svg,'svg',{width,height}),note,page.geometry,color);continue;
    }
    const rects=note.rects||[];
    for(const [nx,ny,nw,nh] of rects){
      const x=nx*width,y=ny*height,w=nw*width,h=nh*height;
      if(note.type==='image'){
        shape(svg,'image',{x,y,width:w,height:h,href:imageUrl(note),preserveAspectRatio:'none'});break;
      }
      if(page.revision && note.type==='highlight'){
        shape(svg,'circle',{cx:x,cy:y+h/2,r:Math.max(3,width*.006),fill:'none',stroke:color,'stroke-width':2});break;
      }
      if(note.type==='region'||['outline','handDrawnCircle'].includes(note.style)){
        shape(svg,'rect',{x,y,width:w,height:h,rx:note.style==='handDrawnCircle'?h/2:0,fill:note.type==='region'?color:'none','fill-opacity':.12,stroke:color,'stroke-width':1.5});
      }else if(note.style==='dotted'||note.style==='dashed'){
        const strip=shape(svg,'svg',{x,y:y+h-.9,width:w,height:1.8,overflow:'hidden'});
        const path=shape(strip,'path',{stroke:color,fill:'none'});
        setUnderlinePattern(path,note.style,w,.9,1.8);
      }else if(['underline','bold','double','wave','del'].includes(note.style)){
        const line=note.style==='del'?y+h/2:y+h;
        const attrs={x1:x,x2:x+w,y1:line,y2:line,stroke:color,'stroke-width':1.8};
        shape(svg,'line',attrs);
        if(note.style==='double')shape(svg,'line',{...attrs,y1:line-3,y2:line-3});
      }else shape(svg,'rect',{x,y,width:w,height:h,fill:color,'fill-opacity':note.style==='mosaic'?1:.52});
    }
  }
  return svg;
}
