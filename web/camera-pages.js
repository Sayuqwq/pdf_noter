// Small page-space copies of decoded tiles. Never request PDF resources here.
// Keep the previous reading positions available after their full-size tiles leave.
const LIMIT=4*1024*1024, EDGE=320, PAGES=24;

export class CameraPages {
  constructor(available, busy) {
    this.available=available;this.busy=busy;this.pages=new Map();this.pending=new Set();
    this.bytes=0;this.idle=0;
  }
  remember(entry) {
    this.pending.add(entry);this.schedule();
  }
  schedule() {
    if(this.idle||!this.pending.size||this.busy())return;
    this.idle=requestIdleCallback(()=>{
      this.idle=0;
      if(this.busy())return;
      const entry=this.pending.values().next().value;
      if(entry){this.pending.delete(entry);if(entry.img.isConnected)this.draw(entry);}
      this.schedule();
    });
  }
  draw(entry) {
    const {page,img,rect,revision,refined}=entry;
    if(page.revision!==revision || !!page.refined!==refined)return;
    let item=this.pages.get(page);
    if(!item){
      const scale=Math.min(1,EDGE/Math.max(page.geometry.width,page.geometry.height));
      const w=Math.max(1,Math.ceil(page.geometry.width*scale)),h=Math.max(1,Math.ceil(page.geometry.height*scale));
      const bytes=w*h*4, budget=Math.min(LIMIT,this.available());
      if(bytes>budget)return;
      this.trim(budget-bytes,PAGES-1);
      const canvas=document.createElement('canvas');canvas.className='camera-page-preview';
      canvas.width=w;canvas.height=h;canvas.setAttribute('aria-hidden','true');
      const context=canvas.getContext('2d');
      if(!context)return;
      item={canvas,context,bytes};page.bitmap.prepend(canvas);this.bytes+=bytes;
    }
    this.pages.delete(page);this.pages.set(page,item);
    const {canvas,context}=item,[x,y,w,h]=rect;
    try{
      context.drawImage(img,x*canvas.width,y*canvas.height,w*canvas.width,h*canvas.height);
    }catch{this.remove(page);}
  }
  remove(page) {
    const item=this.pages.get(page);if(!item)return;
    this.pages.delete(page);this.bytes-=item.bytes;
    item.canvas.remove();item.canvas.width=item.canvas.height=0;
  }
  forget(matches) {
    for(const entry of this.pending)if(matches(entry.page))this.pending.delete(entry);
    for(const page of this.pages.keys())if(matches(page))this.remove(page);
  }
  trim(limit,count=PAGES) {
    while(this.pages.size&&(this.bytes>limit||this.pages.size>count))this.remove(this.pages.keys().next().value);
  }
  clear() {
    cancelIdleCallback(this.idle);this.idle=0;this.pending.clear();this.trim(0);
  }
}
