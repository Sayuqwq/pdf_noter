import {readingBounds} from './view-rotation.js';
import {imageUrl} from './image-formats.js';
import {createPageSurface} from './page-layout.js';
import {updateInk} from './ink-erasure.js';

const svgNS='http://www.w3.org/2000/svg';
const diameter=8;
const place=(node,[x,y,w,h])=>Object.assign(node.style,{
  left:`${x*100}%`,top:`${y*100}%`,width:`${w*100}%`,height:`${h*100}%`});
const circlePoint=([x,y,,height])=>[x,y+height/2];

/** Derive an arrow anchor without requiring an offscreen page to retain mark DOM. */
export function translatedAnchorRects(note,page) {
  if(!page||!note.rects?.length||note.type==='text'||note.type==='link'||note.surface==='notes')return [];
  if(note.type==='highlight'){
    const [x,y]=circlePoint(note.rects[0]);
    const w=Math.min(diameter,page.width),h=Math.min(diameter,page.height);
    const left=page.left+Math.max(0,Math.min(page.width-w,x*page.width-w/2));
    const top=page.top+Math.max(0,Math.min(page.height-h,y*page.height-h/2));
    return [{left,top,width:w,height:h,right:left+w,bottom:top+h}];
  }
  return note.rects.map(([x,y,w,h])=>{
    const left=page.left+x*page.width,top=page.top+y*page.height,width=w*page.width,height=h*page.height;
    return {left,top,width,height,right:left+width,bottom:top+height};
  });
}

/** A passive rendition. Logical pages and mutable annotation records belong to PdfReader. */
export class TranslationPages {
  constructor(reader) {
    this.reader=reader;
    this.lane=document.createElement('section');
    this.lane.className='translation-lane';this.lane.setAttribute('aria-label','译文阅读区');
    this.lane.addEventListener('click',reader.onRetryClick);
    this.lane.addEventListener('click',event=>reader.pdfLinks.click(event));
    this.lane.addEventListener('pointerdown',event=>{
      const page=event.target.closest('.translation-page');
      if(page){reader.currentPage=Number(page.dataset.pageIndex);reader.callbacks.onPageChange?.(reader.currentPage);}
    });
    this.pages=[];this.mounted=new Set();this.waitingForPixels=false;this.notes=new Map();this.ink=new Map();
    this.mode='off';this.revision='';this.revealed=null;this.altKeys=new Set();this.editorAltKeys=new Set();
  }
  close() {
    this.reader.pdfLinks.forget();
    this.cancelLayoutProbe();
    this.stopAlt();this.cancelReveal();this.lane.remove();this.lane.replaceChildren();
    this.pages=[];this.mounted.clear();this.waitingForPixels=false;this.notes.clear();this.ink.clear();
    this.mode='off';this.revision='';
  }
  show(mode,revision) {
    this.reader.pdfLinks.forget();
    this.stopAlt();this.cancelReveal();
    if(this.revision!==revision || !this.pages.length){
      this.cancelLayoutProbe();
      this.ink.clear();
      // Thumbnails need page identity and geometry, not the full-size DOM or text layer.
      this.pages=this.reader.pages.map(({geometry,index})=>({geometry,index,revision,tiles:new Map()}));
      this.mounted.clear();this.lane.replaceChildren();
    }
    this.mode=mode;this.revision=revision;this.lane.dataset.mode=mode;
    this.waitingForPixels=this.editionVisible;
    const parent=this.reader.callbacks.workspace?.paperLayer||this.reader.container;
    if(this.lane.parentElement!==parent)parent.append(this.lane);
    this.setNotes(this.reader.annotations);
    if(mode==='overlay'||mode==='peek')this.listenAlt();
    for(const p of this.pages)this.cover(p.index);
  }
  mount(page) {
    if(!page.el){
      Object.assign(page,createPageSurface(page.geometry,page.index,page.revision));
      this.mounted.add(page);
      this.layoutPage(page);
      this.cover(page.index);
      this.lane.append(page.el);
    }
    return page;
  }
  clientRect(index) {
    const rect=this.reader.getPageClientRect(index);
    if(!rect || this.mode==='off')return null;
    const offset=readingBounds(this.lane).left-readingBounds(this.reader.stage).left;
    return new DOMRect(rect.left+offset,rect.top,rect.width,rect.height);
  }
  cancelLayoutProbe() {
    clearTimeout(this.probeTimer);this.probeTimer=0;
    this.probe?.abort();this.probe=null;this.currentLayout=false;
  }
  checkLayouts(visible) {
    if(this.mode==='off'||this.currentLayout||this.probe||this.probeTimer)return;
    const p=visible.find(page=>page.revision===this.revision && !page.layoutChecked && page.tiles.size);
    if(!p)return;
    const doc=this.reader.document.id,revision=this.revision;
    this.probeTimer=setTimeout(async()=>{
      this.probeTimer=0;
      if(this.pages[p.index]!==p||this.revision!==revision||!p.tiles.size)return;
      const controller=this.probe=new AbortController();
      let retry=0;
      try {
        const url=`/api/documents/${doc}/translations/${revision}/page/${p.index}/layout`;
        const response=await fetch(url,{signal:controller.signal});
        if(!response.ok)throw new Error(String(response.status));
        const {state}=await response.json();
        if(this.pages[p.index]!==p||this.revision!==revision||this.reader.document?.id!==doc)return;
        if(state==='busy'){retry=600;return;}
        if(state==='current')this.currentLayout=true;
        p.layoutChecked=true;
        if(state==='ready')this.reader.applyRefinedPage(p);
      } catch {
        if(!controller.signal.aborted)p.layoutChecked=true;
      } finally {
        if(this.probe===controller){
          this.probe=null;
          this.probeTimer=setTimeout(()=>{this.probeTimer=0;this.reader.schedule();},retry);
        }
      }
    },180);
  }
  layout() {
    for(const p of this.mounted)this.layoutPage(p);
  }
  layoutPage(p) {
    const source=this.reader.pages[p.index],box=source.layoutBox;
    p.layoutBox=box;p.scale=source.scale;
    Object.assign(p.el.style,{left:`${box.left}px`,top:`${box.top}px`,width:`${box.width}px`,height:`${box.height}px`});
    p.el.style.setProperty('--page-layout-scale',this.reader.scale/this.reader.singlePageScale);
    this.reader.scaleText(p);
  }
  indexNotes(notes,indices,preview=null) {
    if(this.mode==='off')return;
    if(indices===null)this.notes.clear();else for(const i of indices)this.notes.delete(i);
    for(const original of notes){
      const note=preview?.id===original.id?preview:original;
      if((indices&&!indices.has(note.pageIndex))||note.type==='text'||note.type==='link'||note.surface==='notes')continue;
      let list=this.notes.get(note.pageIndex);
      if(!list)this.notes.set(note.pageIndex,list=[]);
      list.push(note);
    }
  }
  setNotes(notes,index=null,preview=null) {
    if(this.mode==='off')return;
    this.indexNotes(notes,index===null?null:new Set([index]),preview);
    for(const p of index===null?this.mounted:[this.pages[index]])if(p?.projected){this.release(p);this.paint(p);}
  }
  release(p) {
    if(!p.projected)return;
    for(const item of p.marks.children)if(item.classList.contains('translation-ink'))this.ink.delete(item.dataset.noteId);
    p.marks.replaceChildren();p.projected=false;
  }
  paint(p) {
    if(p.projected)return;
    p.projected=true;
    for(const note of this.notes.get(p.index)||[]){
      if(note.type==='ink'){this.paintInk(p,note);continue;}
      const rects=note.rects||[];
      if(!rects.length)continue;
      if(note.type==='highlight'){
        const [x,y]=circlePoint(rects[0]);
        const mark=document.createElementNS(svgNS,'svg');
        mark.classList.add('translation-circle');mark.dataset.noteId=note.id;mark.setAttribute('viewBox','0 0 8 8');
        const ring=document.createElementNS(svgNS,'circle');
        ring.setAttribute('cx','4');ring.setAttribute('cy','4');ring.setAttribute('r','3.1');
        ring.setAttribute('stroke',note.color||'#f6ce60');ring.setAttribute('stroke-width','1.7');ring.setAttribute('fill','none');
        mark.append(ring);
        mark.style.setProperty('--mark-x',`${100*x}%`);mark.style.setProperty('--mark-y',`${100*y}%`);
        p.marks.append(mark);
      }else if(note.type==='image'&&note.assetId){
        const mark=this.mark(note,'image'),image=document.createElement('img');
        if(note.stretchImage)image.style.objectFit='fill';
        image.src=imageUrl(note);image.alt='';image.draggable=false;
        place(mark,rects[0]);mark.append(image);p.marks.append(mark);
      }else if(note.type==='region'){
        for(const rect of rects){const mark=this.mark(note,'region');place(mark,rect);p.marks.append(mark);}
      }
    }
  }
  mark(note,kind){
    const mark=document.createElement('span');mark.className=`translation-${kind}`;mark.dataset.noteId=note.id;
    mark.style.setProperty('--mark-color',note.color||'#f6ce60');
    return mark;
  }
  previewRegion(note){
    let i=0;
    for(const mark of this.pages[note.pageIndex]?.marks?.children||[]){
      if(mark.dataset.noteId===note.id&&note.rects?.[i])place(mark,note.rects[i++]);
    }
  }
  paintInk(p,note){
    let svg=this.ink.get(note.id);
    if(!svg){
      svg=document.createElementNS(svgNS,'svg');svg.classList.add('translation-ink');svg.dataset.noteId=note.id;
      svg.setAttribute('viewBox',`0 0 ${p.geometry.width} ${p.geometry.height}`);
      svg.setAttribute('preserveAspectRatio','none');p.marks.append(svg);this.ink.set(note.id,svg);
    }
    updateInk(svg,note,p.geometry);
  }
  updateInk(changes){
    if(this.mode==='off')return;
    for(const [id,note] of changes){
      const p=note&&this.pages[note.pageIndex];
      if(p?.projected)this.paintInk(p,note);
      else{this.ink.get(id)?.remove();this.ink.delete(id);}
    }
  }
  get altHeld() { return this.altKeys.size > 0; }
  get editionVisible() {
    return this.mode==='side' || (this.mode==='peek' && this.altHeld) ||
      (this.mode==='overlay' && !this.altHeld);
  }
  wantsTranslated(index) {
    return this.editionVisible && (this.mode!=='overlay' || this.revealed!==index);
  }
  refreshOriginals() {
    this.reader.schedule();this.reader.callbacks.onGeometry?.(true);
  }
  cover(index) {
    const p=this.reader.pages[index], translated=this.pages[index];
    if(!p || !translated)return;
    // The chosen layer owns the whole page, including areas awaiting a tile.
    const showing = this.wantsTranslated(index);
    const covered = showing && this.mode !== 'side';
    if (p.el && p.el.inert !== covered) {
      p.el.inert = covered; p.el.toggleAttribute('data-translation-covered',covered);
    }
    if (translated.el && translated.el.hidden === showing) translated.el.hidden = !showing;
  }
  syncAlt(){
    this.reader.pdfLinks.forget();
    this.waitingForPixels=this.editionVisible;
    for(const p of this.pages)this.cover(p.index);
    this.refreshOriginals();
  }
  stopAlt(){
    this.altEvents?.abort();this.altEvents=null;
    this.editorAltKeys.clear();
    if(this.altHeld){this.altKeys.clear();this.syncAlt();}
  }
  suspendEditorAlt(){
    if(!this.altHeld)return;
    for(const code of this.altKeys)this.editorAltKeys.add(code);
    this.altKeys.clear();this.syncAlt();
  }
  listenAlt(){
    const controller=this.altEvents=new AbortController(), opts={signal:controller.signal,capture:true};
    const reset=()=>{this.editorAltKeys.clear();if(this.altHeld){this.altKeys.clear();this.syncAlt();}};
    window.addEventListener('keydown',e=>{
      if(!['AltLeft','AltRight'].includes(e.code)||e.shiftKey||e.ctrlKey||e.metaKey||e.isComposing||e.getModifierState('AltGraph'))return;
      if(document.getElementById('annotation-composer')){this.editorAltKeys.add(e.code);return;}
      if(e.repeat||this.editorAltKeys.has(e.code))return;
      const was=this.altHeld;this.altKeys.add(e.code);
      if(!was)this.syncAlt();
    },opts);
    window.addEventListener('keyup',e=>{
      this.editorAltKeys.delete(e.code);
      if(this.altKeys.delete(e.code)&&!this.altHeld)this.syncAlt();
    },opts);
    window.addEventListener('blur',reset,opts);
    document.addEventListener('visibilitychange',()=>{if(document.hidden)reset();},opts);
  }
  cancelReveal() {
    this.revealInput?.abort();this.revealInput=null;
    const previous=this.revealed;this.revealed=null;
    if(previous!==null)this.cover(previous);
  }
  reveal(index) {
    this.cancelReveal();
    if(this.mode!=='overlay'||!this.pages[index])return ()=>{};
    this.revealed=index;this.cover(index);this.refreshOriginals();
    const input=this.revealInput=new AbortController();
    return ()=>{
      if(input.signal.aborted)return;
      const workspace=this.reader.callbacks.workspace;
      const restore=event=>{
        if(!event.isTrusted||workspace?.cameraActive||this.altHeld||['AltLeft','AltRight'].includes(event.code)){
          if(workspace?.afterUserInput)workspace.afterUserInput(restore,input.signal);
          return;
        }
        this.cancelReveal();this.refreshOriginals();
      };
      if(workspace?.afterUserInput)workspace.afterUserInput(restore,input.signal);
      else for(const type of ['pointerdown','touchstart','wheel','keydown'])window.addEventListener(type,restore,{signal:input.signal,capture:true,passive:true});
    };
  }
}
