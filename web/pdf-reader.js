import {readingBounds,readingPointer} from './view-rotation.js';
import {localizeCanvasLabel} from './ui-language.js';
import { request, RequestError, isAbortError } from './request.js';
import { applyHighlight, refreshHighlights, finalizeHighlights, textDecorationRect } from './highlight-renderer.js';
import {highlightTextGeometry} from './text-fragments.js';
import {selectionRects,textLayerOrder,wordSeparator} from './pdf-text-geometry.js';
import {installPdfTextSelection} from './pdf-text-selection.js';
import { updateInk, inkHit } from './ink-erasure.js';
import { createPenPath, createStraightPenPath } from './pen-path.js';
import {createPageSurface, pageResourcePath} from './page-layout.js';
import {TranslationPages, translatedAnchorRects} from './translation-reader.js';
import {captureTopAnchor} from './link-position.js';
import {TabPreviews} from './tab-previews.js';
import {DEFER_ANNOTATIONS_AT,highlightGeometryKey} from './tab-annotations.js';
import {MinimapPages} from './minimap-pages.js';
import {CameraPages} from './camera-pages.js';
import {isSourceOnlyMark} from './annotation-links.js';
import {boardPageAtY} from './board-geometry.js';
import {createPdfLinks} from './pdf-links.js';

const MAX_TILE_PIXELS = 4_000_000;
const CACHE_BYTES = 64 * 1024 * 1024;
const CACHE_TILES = 48, OVERVIEW_TILES = 256;
const clamp = (n, lo = 0, hi = 1) => Math.max(lo, Math.min(hi, n));

/** Physical-pixel tiles following the recovered power-of-two subdivision. */
export function tilePlan(width, height, scale, screenSize = 2160, maxPixels = MAX_TILE_PIXELS, clip) {
  if (![width, height, scale, screenSize, maxPixels].every(n => Number.isFinite(n) && n > 0) || maxPixels < 1) return [];
  const pw = Math.ceil(width * scale), ph = Math.ceil(height * scale);
  if (!Number.isFinite(pw) || !Number.isFinite(ph)) return [];
  if(clip && (Math.max(0,clip.left)>=Math.min(width,clip.right) || Math.max(0,clip.top)>=Math.min(height,clip.bottom)))return [];
  let nx = 2 ** Math.max(0, Math.ceil(Math.log2(pw / 1500)));
  let ny = 2 ** Math.max(0, Math.ceil(Math.log2(ph / screenSize)));
  const rasterPadding = maxPixels >= 9 ? 2 : 0;
  // MuPDF rounds fractional clip origins outward; reserve an edge pixel on both sides.
  while ((Math.ceil(pw / nx) + rasterPadding) * (Math.ceil(ph / ny) + rasterPadding) > maxPixels) {
    if (pw / nx >= ph / ny) nx *= 2; else ny *= 2;
  }
  const tw = Math.ceil(pw / nx), th = Math.ceil(ph / ny), result = [];
  const x0=clip?Math.max(0,Math.floor(clip.left*scale/tw)*tw):0;
  const y0=clip?Math.max(0,Math.floor(clip.top*scale/th)*th):0;
  const x1=clip?Math.min(pw,clip.right*scale):pw;
  const y1=clip?Math.min(ph,clip.bottom*scale):ph;
  for (let y = y0; y < y1; y += th) for (let x = x0; x < x1; x += tw) {
    const w = Math.min(tw, pw - x), h = Math.min(th, ph - y);
    result.push({ x: x / scale, y: y / scale, w: w / scale, h: h / scale, pixelWidth: w, pixelHeight: h });
  }
  return result;
}

export function normalizedRect(rect, page) {
  const left = clamp((rect.left - page.left) / page.width);
  const top = clamp((rect.top - page.top) / page.height);
  const right = clamp((rect.right - page.left) / page.width);
  const bottom = clamp((rect.bottom - page.top) / page.height);
  return [left, top, Math.max(0, right - left), Math.max(0, bottom - top)];
}

export function boundsForPoints(points, minSize = 0.003) {
  let left=Infinity,top=Infinity,right=-Infinity,bottom=-Infinity;
  for(const [x,y] of points){left=Math.min(left,x);top=Math.min(top,y);right=Math.max(right,x);bottom=Math.max(bottom,y);}
  const x=clamp(left),y=clamp(top);
  return [x, y, Math.min(1 - x, Math.max(minSize, right - x)), Math.min(1 - y, Math.max(minSize, bottom - y))];
}

const intersects = (a, b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
function tileKey(documentId, page, scale, tile) {
  return `${documentId}:${page.revision||'source'}:${page.refined?'flow:':''}${page.index}:${scale}:${tile.x}:${tile.y}:${tile.w}:${tile.h}`;
}
function updateTilePresentation(page, entry) {
  const current = entry.revision === page.revision && entry.refined === !!page.refined;
  entry.img.style.setProperty('--tile-detail', current ? String(Math.round(entry.scale * 1000) + 1) : '0');
  entry.img.classList.toggle('native-pixels', current && entry.scale === page.nativeScale);
}
function visiblePageClip(box, view, scale) {
  return {left:(view.left-box.left)/scale,top:(view.top-box.top)/scale,
    right:(view.right-box.left)/scale,bottom:(view.bottom-box.top)/scale};
}
/** A real visible text fragment, rather than the empty right edge of a multiline union. */
export function visibleAnchorRect(rects, page, viewport, nearest = false) {
  let closest = null, distance = Infinity;
  for (let i = rects.length - 1; i >= 0; i--) {
    const [x, y, w, h] = rects[i];
    const candidate = { left: page.left + x * page.width, top: page.top + y * page.height,
      right: page.left + (x + w) * page.width, bottom: page.top + (y + h) * page.height };
    if (!intersects(candidate, viewport)) {
      if (nearest) {
        const dx = Math.max(0, viewport.left - candidate.right, candidate.left - viewport.right);
        const dy = Math.max(0, viewport.top - candidate.bottom, candidate.top - viewport.bottom);
        const d = dx * dx + dy * dy;
        if (d < distance) { closest = candidate; distance = d; }
      }
      continue;
    }
    const left = Math.max(candidate.left, viewport.left), top = Math.max(candidate.top, viewport.top);
    const right = Math.min(candidate.right, viewport.right), bottom = Math.min(candidate.bottom, viewport.bottom);
    return { left, top, right, bottom, width: right - left, height: bottom - top };
  }
  return closest && {...closest, width:closest.right - closest.left, height:closest.bottom - closest.top};
}
const position = (el, r) => Object.assign(el.style, { left: `${r[0] * 100}%`, top: `${r[1] * 100}%`, width: `${r[2] * 100}%`, height: `${r[3] * 100}%` });
const svgNS = 'http://www.w3.org/2000/svg';

export class PdfReader {
  constructor(container, callbacks = {}) {
    this.container = container;
    this.scrollContainer = callbacks.scrollContainer || container;
    this.callbacks = callbacks;
    this.document = null;
    this.scale = 1;
    this.singlePageScale = 1;
    this.referenceWidth = 1;
    this.currentPage = 0;
    this.readingMode = 'single';
    this.coverSingle = false;
    this.tool = 'select';
    this.color = '#f6ce60';
    this.penWidth = 2;
    this.pages = [];
    this.pageWindow = new Set();
    this.retiredSurfaces = new Set();
    this.annotations = [];
    this.inkNodes = new Map();
    this.searchMatches = new Map();
    this.searchVersion = 0;
    this.cache = new Map();
    this.tabPreviews = new TabPreviews();
    this.minimapPages = new MinimapPages();
    this.cameraPages = new CameraPages(()=>this.pageBudget()-this.tabPreviews.bytes-this.tileBytes()-this.minimapPages.bytes,()=>this.interactiveZoom||!!this.scrollIdle);
    this.cacheTileLimit = CACHE_TILES;
    this.pending = new Map();
    this.queue = [];
    this.activeJobs = 0;
    this.residentSurfaces = new Set();
    this.generation = 0;
    this.sideWidths=new WeakMap();
    this.sideColumnRatio=0;this.sideReferenceRatio=0;
    this.destroyed = false;
    this.interactiveZoom = false;
    container.classList.add('pdf-reader');
    this.stage = document.createElement('div');
    this.stage.className = 'pdf-stage';
    // A single input leaf also bypasses the browser's native per-pointer DOM
    // hit test through every text span/page while hovering with a fast mouse.
    this.eraserInput = document.createElement('div');
    this.eraserInput.className = 'pdf-eraser-input';
    this.eraserInput.setAttribute('aria-hidden', 'true');
    container.replaceChildren(this.stage, this.eraserInput);
    this.pdfLinks = createPdfLinks(this);
    this.onScroll = () => {
      if(this.callbacks.cameraActive?.())return;
      clearTimeout(this.scrollIdle);
      this.scrollIdle=setTimeout(()=>{
        this.scrollIdle=0;this.cameraPages.schedule();this.schedule();
      },150);
      this.schedule();
    };
    this.onPointerDown = e => {
      const page=e.target.closest('.pdf-page');
      if(page&&this.isTranslatedPage(Number(page.dataset.pageIndex)))return;
      if(page){this.currentPage=Number(page.dataset.pageIndex);this.callbacks.onPageChange?.(this.currentPage);}
      this.pointerDown(e);
    };
    this.onPointerMove = e => this.pointerMove(e);
    this.onPointerUp = e => this.pointerUp(e);
    this.onPointerCancel = e => {
      // A Shift polyline spans separate clicks, not a held pointer capture.
      if(e.type!=='lostpointercapture'||!this.gesture?.straight)this.cancelGesture();
    };
    this.onOutsidePenClick = e => {
      const g=this.gesture;
      if(g?.straight&&(e.button!==0||e.target.closest('.pdf-page')!==g.page.el||e.target.closest('button,a,input,textarea,[contenteditable="true"]')))this.cancelGesture();
    };
    this.onPenKeyDown = e => {
      if(e.key==='Escape'&&this.gesture?.straight&&!e.defaultPrevented){
        this.cancelGesture();e.preventDefault();
      }
    };
    this.onRetryClick = e => {
      const button = e.target.closest('.pdf-retry');
      if (!button) return;
      e.preventDefault(); e.stopPropagation();
      this.retryPage(Number(button.dataset.pageIndex),!!button.closest('.translation-page'));
    };
    this.onOnline = () => {
      for (const index of this.activePages || []) {
        for(const p of [this.pages[index],this.translation.pages[index]]){
          if(p?.el&&(p.textFailed||p.tileFailures.size))this.retryPage(index,!!p.revision);
        }
      }
    };
    this.selectionFrame = 0;
    this.onSelectionEnd = e => {
      if (e.button !== 0 || this.tool !== 'select' || !container.contains(e.target)) return;
      this.queueSelectionRead();
    };
    this.onKeyUp = e => {
      if(e.key==='Shift'&&!e.shiftKey&&this.gesture?.straight){this.finishStraightPen();return;}
      if (this.tool === 'select' && e.key.startsWith('Arrow') && e.shiftKey) this.readSelection();
    };
    this.onAnnotationClick = e => {
      const collapsed = window.getSelection()?.isCollapsed;
      if (this.tool !== 'select' || (!collapsed && e.detail !== 2)) return;
      if(this.isTranslationTarget(e.target)||this.isTranslatedPage(Number(e.target.closest('.pdf-page')?.dataset.pageIndex)))return;
      const id = e.target.closest('.pdf-annotation:not(.pdf-ink)')?.dataset.id;
      // Text stays above translucent marks so dragging through a highlight still selects text.
      // A collapsed click is resolved in page coordinates instead of intercepting pointerdown.
      {
        const el = e.target.closest('.pdf-page');
        if (el) {
          const point=this.textSelection.clickPoint(e);
          const r = readingBounds(el), x = (point.clientX - r.left) / r.width, y = (point.clientY - r.top) / r.height;
          const pageIndex=Number(el.dataset.pageIndex);
          // Keep the text layer selectable: resolve a collapsed search click
          // from page geometry instead of making the highlight intercept drags.
          const searchHit=(this.searchMatches.get(pageIndex)||[]).find(hit=>hit.rects.some(([rx,ry,rw,rh])=>x>=rx&&x<=rx+rw&&y>=ry&&y<=ry+rh));
          const searchSelected=collapsed && searchHit && this.callbacks.onSearchResultSelect?.(searchHit.resultIndex);
          if(this.cleanReading){
            if(searchSelected)e.stopPropagation();
            else if(collapsed)this.pdfLinks.click(e);
            return;
          }
          const hits=this.sourceHits(pageIndex,x,y,r.width);
          if(hits.length){
            const ids=hits.map(note=>note.id);
            const selectSource=()=>{
              if(ids.length>1 && this.callbacks.onAnnotationOverlap)this.callbacks.onAnnotationOverlap(ids,{x:point.clientX,y:point.clientY});
              else this.callbacks.onAnnotationSelect?.(ids[0]);
            };
            const linkHighlights=hits.filter(note=>note.type==='highlight').map(note=>note.id);
            const selectOnClick=hits.length>1||!searchSelected;
            if(linkHighlights.length && this.pdfLinks.click(e,linkHighlights,selectOnClick ? undefined : selectSource))return;
            if(collapsed&&selectOnClick){e.stopPropagation();selectSource();return;}
          }
          if(searchSelected){e.stopPropagation();return;}
        }
      }
      if(!collapsed)return;
      if (id) {
        e.stopPropagation();
        this.callbacks.onAnnotationSelect?.(id);
      } else this.pdfLinks.click(e);
    };
    this.scrollContainer.addEventListener('scroll', this.onScroll, { passive: true });
    container.addEventListener('pointerdown', this.onPointerDown);
    container.addEventListener('pointermove', this.onPointerMove);
    container.addEventListener('pointerup', this.onPointerUp);
    container.addEventListener('pointercancel', this.onPointerCancel);
    container.addEventListener('lostpointercapture', this.onPointerCancel);
    container.addEventListener('click', this.onAnnotationClick);
    container.addEventListener('click', this.onRetryClick);
    window.addEventListener('online', this.onOnline);
    document.addEventListener('pointerup', this.onSelectionEnd);
    document.addEventListener('pointerdown', this.onOutsidePenClick, true);
    document.addEventListener('keydown', this.onPenKeyDown);
    document.addEventListener('keyup', this.onKeyUp);
    this.resizeObserver = new ResizeObserver(() => {
      if(this.callbacks.cameraActive?.()||this.callbacks.windowResizing?.())return;
      if (this.fit && this.document) this.applyScale(this.fitScale());
      this.schedule();
    });
    this.resizeObserver.observe(container);
    if (this.scrollContainer !== container) this.resizeObserver.observe(this.scrollContainer);
    this.translation=new TranslationPages(this);
    this.textSelection=installPdfTextSelection(this);
  }

  async open(doc, {view, restoreAnchor} = {}) {
    this.textSelection.reset();
    cancelAnimationFrame(this.firstMarksFrame);this.firstMarksFrame=0;
    this.pdfLinks.forget();
    this.generation++;
    this.tabPreviews.detach(this.document?.id);
    this.cancelGesture();
    this.abortAll();
    this.clearCache();
    this.clearTranslationView();
    this.residentSurfaces.clear();
    this.document = doc;
    this.currentPage = clamp(view?.pageIndex || 0, 0, Math.max(0,(doc.pages?.length || 0)-1));
    this.annotations = doc.annotations || [];
    this.inkNodes.clear();
    this.pageWindow.clear();
    this.retiredSurfaces.clear();
    this.activePages = new Set();
    this.windowed = doc.pages?.length > 128;
    this.pages = (doc.pages || []).map((geometry,index)=>this.windowed
      ? {geometry,index,revision:null,tiles:new Map()} : createPageSurface(geometry,index));
    const fragment = document.createDocumentFragment();
    if(!this.windowed)for (const p of this.pages) fragment.append(p.el);
    this.fit = true;
    this.referenceWidth = Math.max(1, ...this.pages.map(p => p.geometry.width));
    if (view) {
      const workspace = this.callbacks.workspace, translation = view.translation;
      const mode = translation?.mode === 'side' && workspace ? 'side' : ['overlay','peek'].includes(translation?.mode) ? translation.mode : 'off';
      this.readingMode = mode !== 'side' && view.readingMode === 'double' ? 'double' : 'single';
      this.coverSingle = this.readingMode === 'double' && !!view.coverSingle;
      workspace?.restoreDocumentScale(this.readingMode, view.canvasScale);
      if (mode !== 'off' && translation.revision) {
        if (mode === 'side') {
          this.sideReferenceRatio = Math.round(workspace.baseWidth / 2) / workspace.baseWidth;
          this.sideColumnRatio = translation.sideColumnRatio || this.sideReferenceRatio;
        }
        this.mountTranslation(mode, translation.revision);
      }
    }
    this.scale = this.fitScale();
    this.layout();
    this.stage.replaceChildren(fragment);
    if (view && restoreAnchor) restoreAnchor({...view,pageIndex:this.currentPage});
    else this.scrollContainer.scrollTo(0, 0);
    this.tabPreviews.attach(this);
    // Delay distant source layers on dense documents, including short books
    // whose paper elements already exist. The restored viewport is known now.
    if(this.annotations.length>=DEFER_ANNOTATIONS_AT){
      let pending=false;
      for(const note of this.annotations)if(note.type==='highlight'||note.type==='region'||note.type==='ink'){
        const page=this.pages[note.pageIndex];
        if(page){page.pendingMarks=true;pending=true;}
      }
      if(pending)this.firstMarksFrame=requestAnimationFrame(()=>{
        this.firstMarksFrame=0;
        this.schedule();
      });
      this.translation.setNotes(this.annotations);
    }else this.renderAnnotations();
    this.refresh();
    this.callbacks.onPageChange?.(this.currentPage);
  }

  tileBytes(){return Array.from(this.cache.values()).reduce((n,t)=>n+t.bytes,0);}
  pageBudget(){return CACHE_BYTES-(this.cardPreviews?.bytes||0);}
  cardPreviewRoom(){return CACHE_BYTES-this.tileBytes()-this.cameraPages.bytes-this.tabPreviews.bytes-this.minimapPages.bytes;}
  minimapAvailable(){return this.pageBudget()-this.tileBytes()-this.cameraPages.bytes-this.tabPreviews.bytes;}
  captureTabPreview() {
    this.tabPreviews.capture(this, this.pageBudget()-this.tileBytes()-this.cameraPages.bytes-this.minimapPages.bytes);
  }

  fitColumnWidth() {
    const workspace=this.callbacks.workspace;
    if(this.cleanGrid)return workspace.gridWidth;
    if(this.sideColumnRatio && workspace)return workspace.sideColumnWidth;
    // CSSOM rounds clientWidth after layout zoom. One unit of error per row
    // would shift reading positions far down a long book.
    return workspace?.baseWidth ? Math.round(workspace.baseWidth / 2) : Math.max(1,this.container.clientWidth);
  }
  get cleanGrid(){return !!this.callbacks.workspace?.sheet?.dataset?.cleanColumns&&!this.sideColumnRatio;}
  get pageColumns(){
    if(this.cleanGrid)return Number(this.callbacks.workspace.sheet.dataset.cleanColumns);
    return this.readingMode==='double'&&!this.sideColumnRatio?2:1;
  }
  get pageGap(){return this.callbacks.workspace?.gridMetrics?.gap??0;}
  fitScale() {
    const columns=this.pageColumns;
    return (this.fitColumnWidth()-(columns-1)*this.pageGap)/columns/this.referenceWidth;
  }

  get translationView(){return {mode:this.translation.mode,revision:this.translation.revision};}
  get cleanReading(){return this.callbacks.workspace?.sheet?.hasAttribute?.('data-clean-reading') || false;}
  isTranslatedPage(index){return !!this.translation.pages[index] && this.translation.mode!=='side' && this.translation.wantsTranslated(index);}
  isTranslationTarget(node){
    const el=node?.nodeType===1?node:node?.parentElement;
    return !!el&&this.translation.lane.contains(el);
  }
  translationAnchorRects(note) {
    return this.isTranslatedPage(note.pageIndex)?translatedAnchorRects(note,this.getPageClientRect(note.pageIndex)):null;
  }
  revealTranslationSource(index){return this.translation.reveal(index);}
  /** A completed background run can replace its previous rendition during a source edit. */
  updateTranslationRevision(revision) {
    const translation=this.translation;
    if(translation.mode==='off'||typeof revision!=='string'||!revision)return false;
    if(translation.revision===revision)return true;
    this.pdfLinks.forget();
    this.cameraPages.forget(page=>page.revision && page.revision!==revision);
    this.tabPreviews.forget(this.document.id, part=>part.revision && part.revision!==revision);
    if(translation.mode==='peek')this.discardOtherTranslatedTiles(revision);
    for(const [key,job] of this.pending)if(job.page.revision){
      job.controller.abort();this.pending.delete(key);
    }
    this.queue=this.queue.filter(job=>this.pending.get(job.key)===job);
    for(const p of translation.pages){
      p.revision=revision;p.refined=false;p.layoutChecked=false;
      if(!p.el)continue;
      for(const entry of p.tiles.values())updateTilePresentation(p,entry);
      p.settledScale=null;
      p.wanted.clear();p.tileFailures.clear();
      if(p.textController||p.textLoaded||p.textEmpty||p.textFailed){
        this.textSelection.release(p);
        p.textController?.abort();p.textController=null;p.textLoaded=false;p.textEmpty=false;p.textFailed=false;
        p.words=null;p.text.replaceChildren();delete p.text.dataset.state;p.textStatus.hidden=true;
      }
      if(p.tileErrorNotified||p.status.classList.contains('is-error')){
        p.tileErrorNotified=false;p.status.classList.remove('is-error');p.status.textContent='正在渲染…';localizeCanvasLabel(p.status);p.status.hidden=p.tiles.size>0;
      }
    }
    translation.cancelLayoutProbe();translation.revision=revision;translation.waitingForPixels=translation.editionVisible;
    this.callbacks.onMinimapRendition?.();this.schedule();return true;
  }
  applyRefinedPage(p) {
    this.cameraPages.forget(page=>page===p);
    this.tabPreviews.forget(this.document.id, part=>part.revision===p.revision && part.index===p.index && !part.refined);
    for(const [key,job] of this.pending)if(job.page===p){job.controller.abort();this.pending.delete(key);}
    p.refined=true;this.callbacks.onMinimapRendition?.();p.wanted.clear();p.tileFailures.clear();p.tileErrorNotified=false;
    for(const entry of p.tiles.values())updateTilePresentation(p,entry);
    p.settledScale=null;
    p.textController?.abort();p.textController=null;
    this.textSelection.release(p);
    p.textLoaded=false;p.textEmpty=false;p.textFailed=false;p.words=null;
    p.text.replaceChildren();delete p.text.dataset.state;
    this.schedule();
  }
  clearTranslationView(){
    if(this.translation.mode==='off')return;
    for(const p of this.residentSurfaces)if(p.revision){this.releasePage(p);this.residentSurfaces.delete(p);}
    this.cameraPages.forget(page=>!!page.revision);
    this.translation.close();this.sideColumnRatio=0;
    const workspace=this.callbacks.workspace;
    if(workspace){delete workspace.sheet.dataset.translationMode;workspace.setSideLayout(0);}
    for(const p of this.windowed?this.pageWindow:this.pages){p.el.removeAttribute('data-translation-covered');p.el.inert=false;}
  }
  setTranslationView(view,{preserveSize=true,sideColumnRatio}={}) {
    const mode=view?.mode||'off',revision=view?.revision||'';
    if(!this.document||!['off','side','overlay','peek'].includes(mode)||(mode!=='off'&&(typeof revision!=='string'||!revision)))return false;
    const previous=this.translation.mode,workspace=this.callbacks.workspace;
    if(mode===previous&&(mode==='off'||revision===this.translation.revision))return true;
    if(mode===previous)return this.updateTranslationRevision(revision);
    if(mode==='side'&&!workspace)return false;
    this.tabPreviews.detach(this.document.id);
    if(revision)this.tabPreviews.forget(this.document.id, part=>part.revision && part.revision!==revision);
    const stage=readingBounds(this.stage),scroll=this.scrollContainer,viewport=readingBounds(scroll);
    const unit=this.callbacks.contentScale?.()||1;
    const changesColumns=mode==='side'||previous==='side';
    const anchor=changesColumns?captureTopAnchor({pages:this.pages,stage,viewport,unit,side:this.pageColumns>1?this.pages[this.currentPage]?.side:null}):null;
    const width=workspace?.baseWidth||scroll.clientWidth||1,previousPageWidth=this.pages[this.currentPage]?.layoutBox?.width||width/2;
    const remembered=this.sideWidths.get(this.document);
    this.cancelGesture();this.generation++;this.abortAll();
    if(mode==='off'||this.translation.revision!==revision){
      this.cameraPages.forget(page=>!!page.revision);
      for(const p of this.residentSurfaces)if(p.revision){this.releasePage(p);this.residentSurfaces.delete(p);}
    }
    if(mode==='side'){
      this.sideColumnRatio=Number.isFinite(sideColumnRatio)&&sideColumnRatio>0?sideColumnRatio:previous==='side'?this.sideColumnRatio:
        this.cleanGrid ? .5 : preserveSize ? previousPageWidth/width : remembered?.ratio||previousPageWidth/width;
      this.sideReferenceRatio=previous==='side'?this.sideReferenceRatio:this.singlePageScale*this.referenceWidth/width;
      this.sideWidths.set(this.document,{ratio:this.sideColumnRatio});
      workspace.readingMode('single',false);this.readingMode='single';
    }else this.sideColumnRatio=0;
    this.mountTranslation(mode,revision);
    if(changesColumns){
      this.scale=this.fitScale();this.layout();
    }
    if(previous==='side' && mode!=='side' && preserveSize && !this.cleanGrid){
      // A comparison opened from a spread uses that narrower paper column.
      // Convert it back to the regular single column when the comparison closes.
      const pageWidth=this.pages[this.currentPage].layoutBox.width;
      workspace.canvasZoom(workspace.canvasScale*(previousPageWidth/pageWidth));
    }
    if(anchor){
      const page=this.getPageClientRect(anchor.pageIndex);
      const top=scroll.scrollTop+(page.top+page.height*anchor.y-viewport.top)/this.scrollRatio();
      workspace?.reserveScrollTarget(top);
      let left=scroll.scrollLeft;
      if(mode==='side'&&previous!=='side'){
        const translated=this.translation.clientRect(anchor.pageIndex);
        left+=(translated.left+page.right-viewport.left-viewport.right)/(2*this.scrollRatio());
      }
      scroll.scrollTo({left,top,behavior:'instant'});this.currentPage=anchor.pageIndex;
    }
    this.schedule();this.callbacks.onMinimapRendition?.();this.callbacks.onGeometry?.(true);return true;
  }

  mountTranslation(mode,revision) {
    if(mode==='peek')this.discardOtherTranslatedTiles(revision);
    const workspace = this.callbacks.workspace;
    if(workspace){
      if(mode==='off')delete workspace.sheet.dataset.translationMode;
      else workspace.sheet.dataset.translationMode=mode;
      workspace.setSideLayout(this.sideColumnRatio);
    }
    if(mode==='off')this.translation.close();else this.translation.show(mode,revision);
    if(mode==='off')for(const p of this.windowed?this.pageWindow:this.pages){p.el.removeAttribute('data-translation-covered');p.el.inert=false;}
  }

  discardOtherTranslatedTiles(revision) {
    for(const [key,entry] of this.cache) {
      if(entry.revision && entry.revision!==revision)this.deleteTile(key);
    }
  }

  // The workspace owns column width. Page points have a different display scale
  // on each page, so a landscape insert cannot shrink the rest of the document.
  getPageScale(index) { return this.scale * this.referenceWidth / (this.pages[index]?.geometry.width || this.referenceWidth); }
  getSinglePageScale(index) { return this.singlePageScale * this.referenceWidth / (this.pages[index]?.geometry.width || this.referenceWidth); }

  setReadingMode(mode='single', cover=false) {
    if(mode==='double'&&this.sideColumnRatio)mode='single';
    this.readingMode=mode==='double'?'double':'single';this.coverSingle=!!cover;
    this.cancelGesture();this.generation++;this.abortAll(false);
    this.scale=this.fitScale();this.layout();this.schedule();
  }

  scrollRatio() {
    if (this.callbacks.scrollScale) return this.callbacks.scrollScale();
    return readingBounds(this.scrollContainer).width / this.scrollContainer.offsetWidth || 1;
  }

  getViewportRect(container=this.container) {
    const scroller = this.scrollContainer, r = readingBounds(scroller), ratio = this.scrollRatio();
    const pageArea = readingBounds(container);
    const left = Math.max(pageArea.left, r.left + scroller.clientLeft * ratio);
    const right = Math.max(left, Math.min(pageArea.right, r.left + (scroller.clientLeft + scroller.clientWidth) * ratio));
    const top = r.top + scroller.clientTop * ratio, bottom = top + scroller.clientHeight * ratio;
    return {left,right,top,bottom,width:right-left,height:bottom-top};
  }

  /** Resolve captured pointer coordinates without hit-testing thousands of DOM pages. */
  pageAtClientPoint(x, y) {
    const view = this.getViewportRect();
    if (x < view.left || x >= view.right || y < view.top || y >= view.bottom) return null;
    const stage = readingBounds(this.stage), unit = this.callbacks.contentScale?.() || stage.width / this.stage.offsetWidth || 1;
    x = (x - stage.left) / unit; y = (y - stage.top) / unit;
    let lo = 0, hi = this.rows.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1, row = this.rows[mid];
      if (y < row.top) hi = mid - 1;
      else if (y >= row.top + row.height) lo = mid + 1;
      else return row.pages.find(page => { const b = page.layoutBox;
        if(this.isTranslatedPage?.(page.index))return false;
        return x >= b.left && x < b.left + b.width && y >= b.top && y < b.top + b.height;
      }) || null;
    }
    return null;
  }

  setScale(value) {
    this.fit = value === 'fit';
    const number = this.fit ? this.fitScale() : Number(value);
    if (Number.isFinite(number)) this.applyScale(this.fit ? number : clamp(number, 0.15, 8));
  }

  applyScale(next, preserveCenter = true) {
    if (!this.pages.length || Math.abs(next - this.scale) < 0.00001) return;
    const viewport = this.getViewportRect();
    const cx = (viewport.left + viewport.right) / 2, cy = (viewport.top + viewport.bottom) / 2;
    const page = this.pages[this.currentPage];
    const old = preserveCenter ? this.getPageClientRect(page.index) : null;
    this.generation++;
    this.abortAll(false);
    this.scale = next;
    this.layout();
    if(old){
      const fresh=this.getPageClientRect(page.index);
      this.scrollContainer.scrollLeft+=(fresh.left+(cx-old.left)*fresh.width/old.width-cx)/this.scrollRatio();
      this.scrollContainer.scrollTop+=(fresh.top+(cy-old.top)*fresh.height/old.height-cy)/this.scrollRatio();
    }
    this.schedule();
  }

  layout() {
    this.layoutRevision=(this.layoutRevision||0)+1;
    const referenceColumn=this.callbacks.workspace?.baseWidth;
    this.singlePageScale=(this.sideColumnRatio?this.sideReferenceRatio*(referenceColumn||this.scrollContainer.clientWidth):
      referenceColumn?Math.round(referenceColumn/2):this.fitColumnWidth())/this.referenceWidth;
    const columns=this.pageColumns, gap=this.pageGap;
    const paired=columns===2&&!this.cleanGrid,slot=(this.fitColumnWidth()-(columns-1)*gap)/columns;
    this.stage.dataset.readingMode=this.readingMode;
    this.stage.toggleAttribute('data-clean-grid',this.cleanGrid);
    this.rows=[];
    for(const p of this.pages){
      const offset=p.index+(paired&&this.coverSingle?1:0), row=Math.floor(offset/columns);
      p.side=offset%columns;p.row=row;p.scale=this.getPageScale(p.index);
      (this.rows[row] ||= {pages:[],top:0,height:0}).pages.push(p);
    }
    let top=0;
    for(const row of this.rows){
      row.top=top;row.height=Math.max(...row.pages.map(p=>p.geometry.height*p.scale));
      for(const p of row.pages){
      const width = p.geometry.width * p.scale, height = p.geometry.height * p.scale;
      // A spread shares one spine: left pages end here, right pages start here.
      // Keep page-local geometry unchanged, including mixed sizes and covers.
      const left=paired?(p.side?slot:slot-width):p.side*(slot+gap)+(slot-width)/2;
      p.layoutBox={left,top,width,height};
      if(!this.windowed || this.pageWindow.has(p))this.layoutSourceSurface(p);
      }
      top+=row.height+gap;
    }
    // unload() leaves a zero-height stage. Every open/layout must replace it:
    // overflowing page elements alone cannot extend backgrounds or notes bounds.
    if(this.rows.length)top-=gap;
    this.stage.style.minWidth='0';this.stage.style.height=`${top}px`;
    this.translation.layout();
    this.callbacks.onLayout?.(top);
  }

  layoutSourceSurface(p) {
    const {width,height,left,top}=p.layoutBox;
    Object.assign(p.el.style,{width:`${width}px`,height:`${height}px`,left:`${left}px`,top:`${top}px`});
    p.el.dataset.side=this.pageColumns===2&&!this.cleanGrid&&!p.side?'left':'right';
    p.el.style.setProperty('--page-layout-scale',this.scale/this.singlePageScale);
    p.text.style.setProperty('--page-scale',p.scale);
    this.scaleText(p);
  }

  sourceSurface(p) {
    if(!p.el)Object.assign(p,createPageSurface(p.geometry,p.index));
    return p;
  }

  updatePageWindow(candidates) {
    const keep=new Set(candidates);
    const selection=window.getSelection();
    for(const p of this.pageWindow){
      if(keep.has(p) || this.gesture?.page===p || this.callbacks.hasTextSelection?.(p.index) ||
          (!selection?.isCollapsed && p.el.contains(selection?.anchorNode)))continue;
      this.pdfLinks.detachPage(p);
      p.el.remove();
      this.pageWindow.delete(p);
      if(!p.marks.childElementCount)this.retiredSurfaces.add(p);
    }
    for(const p of candidates){
      if(this.pageWindow.has(p))continue;
      this.sourceSurface(p);
      this.layoutSourceSurface(p);
      if(this.translation.pages[p.index])this.translation.cover(p.index);
      else if(p.el.inert){p.el.inert=false;p.el.removeAttribute('data-translation-covered');}
      // Keep the DOM in reading order when scrolling back up.
      const last=this.stage.lastElementChild;
      const next=last&&Number(last.dataset.pageIndex)>p.index
        ? Array.from(this.stage.children).find(el=>Number(el.dataset.pageIndex)>p.index) : null;
      this.stage.insertBefore(p.el,next);
      this.pageWindow.add(p);
      this.retiredSurfaces.delete(p);
    }
  }

  releaseRetiredSurfaces() {
    for(const p of this.retiredSurfaces){
      if(this.residentSurfaces.has(p)||p.textController||p.tiles.size||p.bitmap.childElementCount||p.text.firstChild)continue;
      this.retiredSurfaces.delete(p);
      if(p.marks.childElementCount)continue;
      // Keep the indexed page and its geometry. The next visit creates fresh
      // layers after outstanding text, tiles and camera previews have left.
      p.el=p.bitmap=p.text=p.marks=p.search=p.status=p.textStatus=null;
    }
  }

  getNotesClientRect(index) {
    const p=this.pages[index],sheet=this.container.closest('#canvas-sheet');if(!p||!sheet||this.cleanGrid)return null;
    const s=readingBounds(sheet),paired=this.readingMode==='double',mirror=paired&&p.side===0;
    const width=this.sideColumnRatio?readingBounds(sheet.querySelector('.notes-pane')).width:s.width/(paired?4:2),left=mirror?s.left:s.right-width;
    const first=this.pages[0].side===p.side?this.pages[0]:this.pages[1];
    const last=this.pages.at(-1).side===p.side?this.pages.at(-1):this.pages.at(-2);
    const stage=readingBounds(this.stage),unit=this.callbacks.contentScale?.() || stage.width/this.stage.offsetWidth || 1;
    const top=first.row===0?s.top:stage.top+this.rows[first.row].top*unit;
    const bottom=last.row===this.rows.length-1?s.bottom:stage.top+(this.rows[last.row].top+this.rows[last.row].height)*unit;
    return {left,right:left+width,top,bottom,width,height:bottom-top,mirror};
  }
  getNotesPageClientRect(index) {
    const page=this.getPageClientRect(index),lane=this.getNotesClientRect(index);if(!page||!lane)return null;
    const left=lane.left+(lane.width-page.width)/2;
    return {left,right:left+page.width,top:page.top,bottom:page.bottom,width:page.width,height:page.height,mirror:lane.mirror};
  }
  notesPageAt(y,index=0) {
    const stage=readingBounds(this.stage),unit=this.callbacks.contentScale?.()||stage.width/this.stage.offsetWidth||1;
    return boardPageAtY(this,(y-stage.top)/unit,index);
  }
  notesHit(x,y) {
    if(this.cleanReading)return null;
    const candidates=this.readingMode==='double'?this.pages.slice(0,2):this.pages.slice(0,1);
    for(const p of candidates){const lane=this.getNotesClientRect(p.index);
      if(x>=lane.left&&x<=lane.right&&y>=lane.top&&y<=lane.bottom)return {pageIndex:this.notesPageAt(y,p.index),mirror:lane.mirror};
    }
    return null;
  }

  setTool(tool) {
    this.textSelection.cancel();
    this.cancelGesture();
    this.tool = ['select', 'region', 'pen', 'image', 'eraser'].includes(tool) ? tool : 'select';
    this.container.dataset.tool = this.tool;
  }
  setColor(color) { this.color = color; }
  setPenWidth(value) { const n = Number(value); if (Number.isFinite(n)) this.penWidth = Math.round(clamp(n, .5, 20) * 2) / 2; }
  setAnnotations(annotations, changedPages=null, changedNote=null) {
    this.annotations=annotations||[];
    if(changedPages===null || (changedPages.size??changedPages.length)>0)this.callbacks.onMinimapNotes?.(changedPages);
    if(changedPages===null)this.renderAnnotations();
    else for(const index of changedPages)this.renderAnnotations(index,changedNote);
    if(changedPages===null||(changedPages.size??changedPages.length)>0)this.schedule();
  }
  setSearchResults(results=[], selected=-1) {
    if(this.searchInput===results&&this.searchLength===results.length&&this.searchSelected===selected)return;
    this.searchInput=results;this.searchLength=results.length;this.searchSelected=selected;
    this.searchMatches.clear();this.searchVersion++;
    results.forEach((hit,index)=>{const list=this.searchMatches.get(hit.pageIndex)||[];list.push({...hit,resultIndex:index,current:index===selected});this.searchMatches.set(hit.pageIndex,list);});
    for(const index of this.activePages||[])this.renderSearch(this.pages[index]);
  }
  renderSearch(p) {
    if(!p?.el||p.searchVersion===this.searchVersion)return;
    p.search.replaceChildren();p.searchVersion=this.searchVersion;
    for(const hit of this.searchMatches.get(p.index)||[])for(const rect of hit.rects){const mark=document.createElement('span');mark.className='pdf-search-hit'+(hit.current?' current':'');mark.dataset.resultIndex=hit.resultIndex;position(mark,rect);p.search.append(mark);}
  }
  previewRegion(note) {
    const page=this.pages[note.pageIndex]; if(!page) return;
    let index=0;
    for(const mark of page.marks?.querySelectorAll('.pdf-mark-region[data-id="'+CSS.escape(note.id)+'"]')||[]) {
      if(mark.dataset.id===note.id && note.rects[index]) position(mark,note.rects[index++]);
    }
    this.translation.previewRegion(note);
  }

  retryPage(index = this.currentPage, translated=false) {
    const p = translated?this.translation.pages[index]:this.pages[index];
    if (!p?.el || this.destroyed) return;
    p.textFailed = false; p.textStatus.hidden = true;
    p.tileFailures.clear(); p.tileErrorNotified = false;
    p.status.classList.remove('is-error');
    p.status.replaceChildren(document.createTextNode('正在重新加载…'));
    p.status.hidden = p.tiles.size > 0;
    this.schedule();
  }

  showPageError(p, kind, error) {
    const status = kind === 'text' ? p.textStatus : p.status;
    const message = document.createElement('span');
    message.textContent = kind === 'text'
      ? `第 ${p.index + 1} 页文字暂时无法加载，重试后即可继续选字。`
      : `第 ${p.index + 1} 页画面暂时无法加载。`;
    const retry = document.createElement('button');
    retry.type = 'button'; retry.className = 'pdf-retry'; retry.dataset.pageIndex = p.index;
    retry.textContent = '重试'; retry.setAttribute('aria-label', `重试第 ${p.index + 1} 页${kind === 'text' ? '文字' : '画面'}`);
    status.replaceChildren(message, retry); localizeCanvasLabel(status); status.hidden = false; status.classList.add('is-error');
    const normalized = new RequestError(`${message.textContent} ${error instanceof RequestError ? error.message : '请检查本地服务后重试。'}`,
      { kind: error.kind || 'resource', status: error.status || 0, cause: error });
    if (kind === 'text' || !p.tileErrorNotified) this.callbacks.onError?.(normalized);
    if (kind !== 'text') p.tileErrorNotified = true;
  }

  schedule() {
    if (this.frame || this.destroyed) return;
    if(this.interactiveZoom){
      if(!this.zoomPlanTimer)this.zoomPlanTimer=setTimeout(()=>{
        this.zoomPlanTimer=0;
        if(this.interactiveZoom&&!this.destroyed)this.refresh();
      },this.callbacks.workspace?.cameraSweeping?180:this.callbacks.cameraActive?.()?90:48);
      return;
    }
    this.frame = requestAnimationFrame(() => { this.frame = null; this.refresh(); });
  }

  setInteractiveZoom(active) {
    if(this.interactiveZoom===active)return;
    clearTimeout(this.zoomPlanTimer);this.zoomPlanTimer=0;
    this.interactiveZoom=active;
    // Keep decoded images as immediate visual feedback. Do not let obsolete
    // scale requests occupy the native worker while the wheel is still moving.
    this.abortAll(!!active);
    if(active)for(const p of this.residentSurfaces){
      p.parkedForCamera=true;
      p.wanted.clear();
    }
    if(!active)this.cameraPages.schedule();
    this.schedule();
  }

  refresh() {
    if (this.destroyed || !this.document || !this.pages.length || this.callbacks.windowResizing?.()) return;
    const motion=this.interactiveZoom;
    const stage=readingBounds(this.stage),unit=this.callbacks.contentScale?.() || stage.width/this.stage.offsetWidth || 1;
    const view=this.getViewportRect(this.container);
    let nearest = 0, distance = Infinity, largestOverlap = 0;
    const visible = [], pageRects = new Map();
    const peek=this.translation.mode==='peek';
    const showEdition=this.translation.editionVisible;
    // Peek normally displays only the original. Reading the hidden edition's
    // rectangles on every scroll can force layout of its entire column.
    const translatedLane=showEdition?readingBounds(this.translation.lane):null;
    const translatedView=showEdition?this.getViewportRect(this.translation.lane):null;
    const viewportFor=p=>p.revision?translatedView:view;
    const enabled=p=>p.revision ? showEdition && translatedView.width>0 && this.translation.wantsTranslated(p.index) :
      (peek||!this.isTranslatedPage(p.index))&&view.width>0;
    // Find the visible rows in document coordinates without visiting the whole book.
    const rowAt=y=>{
      let lo=0,hi=this.rows.length-1;
      while(lo<hi){
        const mid=(lo+hi)>>>1,row=this.rows[mid];
        if(row.top+row.height<=y)lo=mid+1;else hi=mid;
      }
      return lo;
    };
    const firstRow=Math.max(0,rowAt((view.top-stage.top)/unit)-1);
    const lastRow=Math.min(this.rows.length-1,rowAt((view.bottom-stage.top)/unit)+1);
    const candidates=this.rows.slice(firstRow,lastRow+1).flatMap(row=>row.pages);
    if(this.windowed)this.updatePageWindow(candidates);
    if(!this.firstMarksFrame){
      const pending=candidates.filter(p=>p.pendingMarks);
      for(const p of pending)this.paintSourceAnnotations(p.index);
      // Geometry callbacks measure marks. Finish all DOM writes first.
      for(const p of pending)this.callbacks.onGeometry?.(p.index);
    }
    let currentVisible=false;
    for (const p of candidates) {
      const box=p.layoutBox,left=stage.left+box.left*unit,top=stage.top+box.top*unit;
      const r = {left,top,right:left+box.width*unit,bottom:top+box.height*unit,width:box.width*unit,height:box.height*unit};
      const d = Math.abs((r.top + r.bottom) / 2 - (view.top + view.bottom) / 2);
      if (d < distance && largestOverlap === 0) { distance = d; nearest = p.index; }
      if(r.bottom<=view.top||r.top>=view.bottom)continue;
      const sourceVisible=enabled(p)&&r.right>view.left&&r.left<view.right;
      if(sourceVisible){visible.push(p);pageRects.set(p,r);}
      const other=this.translation.pages[p.index];
      let translationVisible=false;
      if(other&&enabled(other)){
        const left=translatedLane.left+box.left*unit,right=left+r.width;
        translationVisible=right>translatedView.left&&left<translatedView.right;
        if(translationVisible){visible.push(this.translation.mount(other));pageRects.set(other,{...r,left,right});}
      }
      const overlap = sourceVisible||translationVisible?Math.max(0,Math.min(r.bottom,view.bottom)-Math.max(r.top,view.top)):0;
      if(p.index===this.currentPage && overlap>0)currentVisible=true;
      if (overlap > largestOverlap || (overlap>0&&overlap===largestOverlap&&p.index===this.currentPage)) { largestOverlap = overlap; nearest = p.index; }
    }
    if(this.cleanGrid&&currentVisible)nearest=this.currentPage;
    if(this.translation.waitingForPixels && !visible.some(p=>p.revision && !p.tiles.size && !p.tileErrorNotified))
      this.translation.waitingForPixels=false;
    const preferTranslation=this.translation.waitingForPixels || (peek && this.translation.altHeld);
    if(motion){
      this.refineMovingView(visible,pageRects,viewportFor);
      const bounds=this.callbacks.workspace?.cameraBounds;
      if(this.callbacks.cameraActive?.() && (!bounds || this.lastConnectorBounds!==bounds)){
        this.lastConnectorBounds=bounds;this.callbacks.onGeometry?.();
      }
      if(this.callbacks.cameraActive?.() && !bounds && nearest!==this.currentPage){
        this.currentPage=nearest;this.callbacks.onPageChange?.(nearest);
      }
      return;
    }
    if(showEdition)this.translation.checkLayouts(visible);
    if (nearest !== this.currentPage) { this.currentPage = nearest; this.callbacks.onPageChange?.(nearest); }
    const scrolling=!!this.scrollIdle || this.fastPan;
    // Keep current page and rendition in sync on every frame, but budget tile
    // planning while the viewport moves. A newly entered page gets first paint.
    const frameKey=[this.generation,this.translation.mode,this.translation.revision,showEdition,
      this.translation.revealed,firstRow,lastRow].join(':');
    const overview=(this.callbacks.canvasScale?.()??1)*(this.cleanGrid?this.scale/this.singlePageScale:1)<.25;
    // A complete miniature tile has no scroll-dependent source crop. Keep
    // page indication live; reuse the tile plan until the visible set changes.
    const overviewKey=overview?
      [frameKey,this.layoutRevision,unit,view.width,view.height,translatedView?.width,window.devicePixelRatio,
        ...visible.map(p=>p.revision?(p.refined?'r':'t')+p.index:p.index)].join('|'):null;
    if(scrolling&&overviewKey&&overviewKey===this.fullOverviewPlan&&visible.every(p=>p.wanted.size===1&&p.tiles.has(p.wanted.values().next().value)))return;
    const now=performance.now();
    if(scrolling && frameKey===this.motionWindow && now-this.lastMotionPlan<80)return;
    this.motionWindow=frameKey;this.lastMotionPlan=now;
    const first = Math.max(0, (visible[0]?.index ?? nearest) - 1);
    const last = Math.min(this.pages.length - 1, (visible.at(-1)?.index ?? nearest) + 1);
    const nearby=p=>p.index>=first&&p.index<=last;
    const retainedSurface=p=>nearby(p)&&enabled(p);
    const resources=[];
    for(let i=first;i<=last;i++){
      const page=this.pages[i],copy=this.translation.pages[i];
      if(enabled(page))resources.push(this.sourceSurface(page));
      if(copy&&enabled(copy))resources.push(this.translation.mount(copy));
    }
    for(const page of this.residentSurfaces){
      if(retainedSurface(page))continue;
      if(page.el.hasAttribute('data-render-window'))page.el.removeAttribute('data-render-window');
      // Keep a bounded number of nearby text layers and cached bitmaps while
      // scrolling. Catch up on eviction and selection-quality text after idle.
      if(scrolling && page.index>=first-2 && page.index<=last+2 && enabled(page)) continue;
      const park=(peek && !!page.revision && nearby(page)) || page.parkedForCamera;
      if(!park || page.wanted.size || page.projected || page.textLoaded)this.releasePage(page,park);
      if(!page.tiles.size&&!page.text.firstChild&&!page.textController)this.residentSurfaces.delete(page);
    }
    const screenSize = Math.max(window.screen?.availWidth || 1920, window.screen?.availHeight || 1080);
    const tileBudget = this.pageBudget()-this.tabPreviews.bytes-this.cameraPages.bytes-this.minimapPages.bytes;
    let resolutionRatio = Math.min(window.devicePixelRatio || 1, 3, Math.sqrt((tileBudget / 8) / Math.max(1, view.width * view.height)));
    let physicalScales, plans;
    // At 8% a spread overview can show more than 48 whole pages. Tiny previews
    // share the same decoded-byte budget, with a separate fixed entry ceiling.
    this.cacheTileLimit=this.tileLimit(visible.length);
    // Tile edges can overdraw the viewport. Include that real allocation in the budget.
    for (let attempt = 0; attempt < 8; attempt++) {
      plans = new Map(); physicalScales = new Map(); let cost = 0;
      for (const p of visible) {
        const rect = pageRects.get(p);
        const screenScale = rect.width / p.geometry.width;
        const physicalScale = clamp(Math.round(screenScale * resolutionRatio * 1000) / 1000, .05, 8);
        physicalScales.set(p, physicalScale);
        const tiles = tilePlan(p.geometry.width,p.geometry.height,physicalScale,screenSize,MAX_TILE_PIXELS,
          visiblePageClip(rect,viewportFor(p),screenScale));
        plans.set(p, tiles);
        cost += tiles.reduce((sum, tile) => sum + tile.pixelWidth * tile.pixelHeight * 4, 0);
      }
      const count=[...plans.values()].reduce((sum,tiles)=>sum+tiles.length,0);
      if (cost <= tileBudget * .8 && count<=this.cacheTileLimit) break;
      resolutionRatio *= .75;
    }
    let remaining=this.cacheTileLimit, remainingBytes=tileBudget*.8;
    const centerDistance=p=>{
      const rect=pageRects.get(p);
      return rect ? Math.abs((rect.top+rect.bottom-view.top-view.bottom)/2) : Infinity;
    };
    const comparePriority=(a,b)=>{
      if(preferTranslation && !!a.revision!==!!b.revision)return a.revision ? -1 : 1;
      return centerDistance(a)-centerDistance(b);
    };
    const priority=[...visible].sort(comparePriority);
    for(const index of priority){
      const accepted=[];
      for(const tile of plans.get(index)||[]){const bytes=tile.pixelWidth*tile.pixelHeight*4;if(remaining>0&&bytes<=remainingBytes){accepted.push(tile);remaining--;remainingBytes-=bytes;}}
      plans.set(index,accepted);
    }
    this.activePages = new Set();
    for (let i = first; i <= last; i++) this.activePages.add(i);
    this.fullOverviewPlan=overviewKey&&visible.every(p=>{
      const tiles=plans.get(p),t=tiles?.[0];
      return tiles?.length===1&&t.x===0&&t.y===0&&t.w>=p.geometry.width&&t.h>=p.geometry.height;
    })?overviewKey:null;
    // Controllers outside this window are aborted below; they must not reserve
    // all slots and leave the newly visible pages waiting for another input.
    let textSlots=Math.max(0,2-resources.reduce((n,p)=>n+!!(p.textController&&retainedSurface(p)),0));
    const textPages=new Set();
    for(const p of priority){
      if(overview||p.textLoaded||p.textEmpty||p.textController||p.textFailed)continue;
      if(textSlots--<=0)break;textPages.add(p);
    }
    for (const p of resources) {
      this.residentSurfaces.add(p);
      if(!p.el.hasAttribute('data-render-window'))p.el.setAttribute('data-render-window','');
      p.parkedForCamera=false;
      if(p.revision)this.translation.paint(p);
      else {
        this.renderSearch(p);
        if(!scrolling && p.pendingHighlightRefresh){
          p.pendingHighlightRefresh=false;refreshHighlights(p);
        }
      }
      if (p.tileFailureGeneration !== this.generation) {
        p.tileFailures.clear(); p.tileFailureGeneration = this.generation; p.tileErrorNotified = false;
        if (p.status.classList.contains('is-error')) {
          p.status.classList.remove('is-error'); p.status.textContent = '正在渲染…';localizeCanvasLabel(p.status); p.status.hidden = p.tiles.size > 0;
        }
      }
      // Overview text is unreadable, but thousands of spans and font measures
      // compete with the next input. Restore it at reading size; keep live selection.
      if(overview)this.releaseText(p);
      p.wanted = new Set();
      const physicalScale = physicalScales.get(p);
      const rect=pageRects.get(p);
      if(rect){
        // Use the actual display density, before cache budgets or zoom limits.
        const nativeScale=Math.round(rect.width / p.geometry.width * (window.devicePixelRatio || 1) * 1000)/1000;
        if(p.nativeScale!==nativeScale){
          p.nativeScale=nativeScale;
          for(const entry of p.tiles.values())updateTilePresentation(p,entry);
        }
      }
      let allCached=true;
      for (const tile of plans.get(p) || []) {
        const key = tileKey(this.document.id,p,physicalScale,tile);
        p.wanted.add(key);
        if (p.tiles.has(key)) { this.touch(key); continue; }
        allCached=false;
        if (!this.pending.has(key) && !p.tileFailures.has(key)) {
          const controller = new AbortController();
          const job = { key, page: p, tile, scale: physicalScale, generation: this.generation, controller, started: false };
          this.pending.set(key, job); this.queue.push(job);
        }
      }
      if(allCached && p.wanted.size && (p.settledScale!==physicalScale || p.preview))
        this.settlePageTiles(p,physicalScale);
    }
    for (const [key, job] of this.pending) if (!retainedSurface(job.page) || !job.page.wanted.has(key)) {
      job.controller.abort(); this.pending.delete(key);
    }
    this.queue = this.queue.filter(job => this.pending.get(job.key) === job);
    if(showEdition || this.callbacks.cameraActive?.())this.queue.sort((a,b)=>comparePriority(a.page,b.page));
    this.pump();
    if(!scrolling && !this.translation.waitingForPixels)for(const p of textPages)this.loadText(p);
    this.trimCache();
    this.releaseRetiredSurfaces();
    this.callbacks.onGeometry?.();
  }

  tileLimit(visible){
    if(visible<=CACHE_TILES)return CACHE_TILES;
    // A tall grid can contain more than 256 tiny pages. One slot per visible
    // paper prevents permanently blank rows; the decoded-byte cap still applies.
    return this.cleanGrid?Math.max(OVERVIEW_TILES,visible):OVERVIEW_TILES;
  }
  refineMovingView(visible,rects,viewportFor) {
    // Plan only screen pixels. Text layers, document layout and connector
    // geometry stay on the normal idle path. Never enqueue a trail of scales.
    const anchor=this.callbacks.workspace?.zoomAnchor;
    const workspace=this.callbacks.workspace;
    const backingScale=workspace?.cameraRasterScale;
    this.activePages=new Set(visible.map(p=>p.index));
    this.cacheTileLimit=this.tileLimit(visible.length);
    const candidates=[];
    for(const p of visible){
      if(!p.revision&&this.isTranslatedPage(p.index))continue;
      const box=rects.get(p),view=viewportFor(p);
      if(workspace?.cameraActive)p.parkedForCamera=true;
      this.residentSurfaces.add(p);
      if(!p.el.hasAttribute('data-render-window')){
        p.el.setAttribute('data-render-window','');
        if(p.revision)this.translation.paint(p);else this.renderSearch(p);
      }
      // During a fast multi-screen sweep, repeatedly uploading finer levels
      // for a passing page costs a frame and the page immediately leaves.
      // Reuse readable native pixels at the focus, still filling missing pages.
      const physical=box.width/p.geometry.width*Math.min(window.devicePixelRatio||1,3);
      // The cached camera backing has a known resolution. Finer requests
      // only upload and evict pixels the compositor cannot show in flight.
      const density=backingScale?physical*Math.min(2,backingScale/workspace.canvasScale):physical;
      if(workspace?.cameraSweeping&&p.tiles.size){
        const cx=((Math.max(view.left,box.left)+Math.min(view.right,box.right))*.5-box.left)/box.width;
        const cy=((Math.max(view.top,box.top)+Math.min(view.bottom,box.bottom))*.5-box.top)/box.height;
        const covered=[...p.tiles.values()].some(({rect:[x,y,w,h],scale,refined})=>
          !!refined===!!p.refined && scale>=Math.min(physical,density)*.7 && cx>=x&&cx<x+w&&cy>=y&&cy<y+h);
        if(covered)continue;
      }
      const level=backingScale?density:2**(Math.ceil(2*Math.log2(density))/2);
      const scale=clamp(Math.round(level*1000)/1000,.05,8);
      const screen=box.width/p.geometry.width;
      const x=anchor?.x??(view.left+view.right)/2,y=anchor?.y??(view.top+view.bottom)/2;
      for(const t of tilePlan(p.geometry.width,p.geometry.height,scale,1000,512*1024,visiblePageClip(box,view,screen))){
        const left=Math.max(view.left,box.left+t.x*screen),top=Math.max(view.top,box.top+t.y*screen);
        const right=Math.min(view.right,box.left+(t.x+t.w)*screen),bottom=Math.min(view.bottom,box.top+(t.y+t.h)*screen);
        if(right<=left||bottom<=top)continue;
        const key=tileKey(this.document.id,p,scale,t);
        const distance=Math.hypot(Math.max(left-x,0,x-right),Math.max(top-y,0,y-bottom));
        candidates.push({key,page:p,tile:t,scale,distance,minimumScale:Math.min(8,density,physical)*.98,
          left:(left-box.left)/box.width,top:(top-box.top)/box.height,
          right:(right-box.left)/box.width,bottom:(bottom-box.top)/box.height});
      }
    }
    // Limit the entire requested level, including already resident pieces.
    // Otherwise an oversized HiDPI viewport could repeatedly fetch its own evictions.
    const wanted=new Set(),retained=new Set();
    let best,bytes=(this.pageBudget()-this.cameraPages.bytes-this.tabPreviews.bytes-this.minimapPages.bytes)*.8;
    let slots=this.cacheTileLimit;
    for(const c of candidates.sort((a,b)=>a.distance-b.distance)){
      if(c.page.tileFailures.has(c.key))continue;
      let reuse=c.page.tiles.has(c.key)?c.key:null;
      if(!reuse)for(const [key,e] of c.page.tiles){
        const [x,y,w,h]=e.rect;
        if(e.revision===c.page.revision && !!e.refined===!!c.page.refined &&
           e.scale>=c.minimumScale && x<=c.left+1e-7 && y<=c.top+1e-7 &&
           x+w>=c.right-1e-7 && y+h>=c.bottom-1e-7){reuse=key;break;}
      }
      if(reuse&&retained.has(reuse))continue;
      const cost=reuse?this.cache.get(reuse).bytes:(c.tile.pixelWidth+2)*(c.tile.pixelHeight+2)*4;
      if(slots===0||cost>bytes)continue;
      slots--;bytes-=cost;
      if(reuse)retained.add(reuse);
      else {wanted.add(c.key);best??=c;}
    }
    for(const [key,job] of this.pending){
      if(wanted.has(key))continue;
      job.controller.abort();job.page.wanted.delete(key);this.pending.delete(key);
    }
    this.queue=this.queue.filter(job=>this.pending.has(job.key));
    for(const key of retained)this.touch(key);
    if(!best||this.pending.size)return;
    const job={...best,generation:this.generation,controller:new AbortController(),started:false};
    job.page.wanted.clear();job.page.wanted.add(job.key);
    this.pending.set(job.key,job);this.queue.push(job);this.pump();
  }

  pump() {
    const concurrency=this.interactiveZoom?1:3;
    while (this.activeJobs < concurrency && this.queue.length) {
      const job = this.queue.shift();
      if (job.controller.signal.aborted || this.pending.get(job.key) !== job) continue;
      job.started = true; this.activeJobs++;
      this.fetchTile(job).finally(() => {
        this.activeJobs--;
        if (this.pending.get(job.key) === job) this.pending.delete(job.key);
        if(this.interactiveZoom)this.schedule();
        this.pump();
      });
    }
  }

  async fetchTile(job) {
    const { page: p, tile: t, controller } = job;
    try {
      const query = new URLSearchParams({ scale: job.scale, x: t.x, y: t.y, w: t.w, h: t.h });
      if(p.refined)query.set('layout','2');
      const response = await request(`${pageResourcePath(this.document.id,p,'tile')}?${query}`, { signal: controller.signal });
      if (!response.ok) throw new RequestError(`画面请求未完成（HTTP ${response.status}）。`, { kind: 'http', status: response.status });
      const blob = await response.blob();
      if (controller.signal.aborted || job.generation !== this.generation || !this.activePages?.has(p.index)) return;
      const url = URL.createObjectURL(blob), img = new Image();
      img.className = 'pdf-tile'; img.alt = ''; img.draggable = false; img.src = url;
      try { await img.decode(); } catch { URL.revokeObjectURL(url); throw new Error(`第 ${p.index + 1} 页图像解码失败`); }
      if (controller.signal.aborted || job.generation !== this.generation || !this.activePages?.has(p.index)) { URL.revokeObjectURL(url); return; }
      const rect = [t.x / p.geometry.width, t.y / p.geometry.height, t.w / p.geometry.width, t.h / p.geometry.height];
      position(img, rect);
      const entry = { img, url, rect, bytes: img.naturalWidth * img.naturalHeight * 4, page: p, revision:p.revision, refined:!!p.refined, scale: job.scale, motion:this.interactiveZoom };
      updateTilePresentation(p,entry);
      p.settledScale=null;
      p.tiles.set(job.key, entry); this.cache.set(job.key, entry); p.bitmap.append(img);
      if(this.interactiveZoom){
        p.wanted.delete(job.key);
        p.status.hidden=true;
      }else if(p.wanted.size && [...p.wanted].every(key => p.tiles.has(key)))this.settlePageTiles(p,job.scale);
      this.trimCache();
      if(p.revision && this.translation.waitingForPixels){
        this.translation.waitingForPixels=false;this.schedule();
      }
      if(!this.interactiveZoom)this.cameraPages.remember(entry);
      if(!p.revision){
        if(this.interactiveZoom||this.scrollIdle)p.pendingHighlightRefresh=true;
        else refreshHighlights(p,rect);
      }else if(!p.layoutChecked&&!this.translation.currentLayout)this.translation.checkLayouts([p]);
    } catch (error) {
      if (isAbortError(error, controller.signal) || job.generation !== this.generation) return;
      p.tileFailures.add(job.key);
      this.showPageError(p, 'tile', error);
      if(p.revision && this.translation.waitingForPixels)this.schedule();
    }
  }

  settlePageTiles(p,scale) {
    p.preview?.remove(); p.preview=null;
    p.status.hidden=true; p.status.classList.remove('is-error'); p.tileErrorNotified=false;
    for(const [key,entry] of p.tiles){
      const keepDetail=entry.motion && entry.scale>scale;
      if(entry.revision!==p.revision || entry.refined!==!!p.refined || (entry.scale!==scale && !keepDetail))
        this.deleteTile(key);
    }
    p.settledScale=scale;
  }

  async loadText(p) {
    if (p.textLoaded || p.textEmpty || p.textController || p.textFailed) return;
    const controller = new AbortController(), documentId = this.document.id;
    p.textController = controller;
    try {
      const response = await request(pageResourcePath(documentId,p,'text')+(p.refined?'?layout=2':''), { signal: controller.signal });
      if (!response.ok) throw new RequestError(`文字请求未完成（HTTP ${response.status}）。`, { kind: 'http', status: response.status });
      const data = await response.json();
      if (controller.signal.aborted || this.document?.id !== documentId) return;
      if (!Array.isArray(data.words)) throw new RequestError('文字数据格式有误，请重新打开文档后重试。', { kind: 'data' });
      const fragment = document.createDocumentFragment();
      // Adjacent pages have no text separator of their own. Keep it outside
      // the first word so a selection within this page never picks it up.
      if(p.index&&data.words.length)fragment.append(' ');
      let previous=null;
      for (const index of textLayerOrder(data.words)) {
        const word=data.words[index];
        const span = document.createElement('span');
        // Separators belong between words, never inside a scaled word box.
        const gap=wordSeparator(previous,word);
        if(gap)fragment.append(gap);
        previous=word;
        span.textContent = word.text;
        span.dataset.rect = JSON.stringify(word.rect);
        span.dataset.line = `${word.block}:${word.line}`;
        span.dataset.wordIndex = String(index);
        position(span, word.rect);
        fragment.append(span);
      }
      p.text.replaceChildren(fragment); p.textLoaded = true;
      p.words = data.words;
      p.textVersion = (p.textVersion || 0) + 1;
      p.textEmpty = Array.isArray(data.words) && data.words.length === 0;
      p.textFailed = false; p.textStatus.hidden = true;
      p.text.dataset.state = p.textEmpty ? 'empty' : 'ready';
      this.scaleText(p);
      this.textSelection.loaded();
      // Scans return no words. Do not rebuild every page's annotation DOM for
      // each empty extraction in a zoomed-out overview.
      if(!p.revision&&p.words.length&&!p.pendingMarks){
        const highlights=this.annotations.filter(note=>note.type==='highlight'&&note.pageIndex===p.index);
        if(highlights.some(n=>p.highlightGeometry.get(n.id)?.textVersion!==p.textVersion))this.renderAnnotations(p.index);
        if(highlights.length)this.callbacks.onGeometry?.(p.index);
      }
    } catch (error) {
      if (!isAbortError(error, controller.signal) && this.document?.id === documentId) {
        p.textFailed = true; p.text.dataset.state = 'error'; this.showPageError(p, 'text', error);
      }
    } finally {
      if (p.textController === controller) p.textController = null;
      if(!controller.signal.aborted&&this.document?.id===documentId)this.schedule();
    }
  }

  scaleText(p) {
    if (!p.textLoaded) return;
    const context = this.measureContext ||= document.createElement('canvas').getContext('2d');
    for (const span of p.text.children) {
      const r = JSON.parse(span.dataset.rect), word = p.words?.[Number(span.dataset.wordIndex)];
      const direction = word?.direction || [1, 0];
      const angle = Math.round(Math.atan2(direction[1], direction[0]) / (Math.PI/2))*90;
      const vertical = Math.abs(angle) === 90;
      const height = (vertical ? r[2] * p.geometry.width : r[3] * p.geometry.height) * p.scale;
      const font = `${Math.max(1, height * .85)}px sans-serif`;
      span.style.font = font; context.font = font;
      const measuredWidth = Math.max(1, context.measureText(span.textContent).width);
      span.style.width = `${measuredWidth}px`;
      span.style.left = `${(r[0] + (angle === 90 || Math.abs(angle) === 180 ? r[2] : 0))*100}%`;
      span.style.top = `${(r[1] + (angle === -90 || Math.abs(angle) === 180 ? r[3] : 0))*100}%`;
      const length = (vertical ? r[3]*p.geometry.height : r[2]*p.geometry.width)*p.scale;
      span.style.transform = `rotate(${angle}deg) scaleX(${length / measuredWidth})`;
    }
  }

  cancelSelectionRead() {
    if (this.selectionFrame) cancelAnimationFrame(this.selectionFrame);
    this.selectionFrame = 0;
  }
  queueSelectionRead(){
    this.cancelSelectionRead();
    const doc=this.document;
    this.selectionFrame=requestAnimationFrame(()=>{
      this.selectionFrame=0;
      if(doc&&doc===this.document&&this.tool==='select')this.readSelection();
    });
  }

  readSelection() {
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || !selection.rangeCount) {
      this.callbacks.onSelectionCleared?.();
      return;
    }
    if (this.isTranslationTarget(selection.anchorNode) || this.isTranslationTarget(selection.focusNode)) {
      this.callbacks.onSelectionCleared?.();
      return;
    }
    const nodePage = node => (node?.nodeType === 1 ? node : node?.parentElement)?.closest('.pdf-page');
    const start = nodePage(selection.anchorNode), end = nodePage(selection.focusNode);
    if (!start || !this.stage.contains(start) || start !== end) {
      this.callbacks.onSelectionCleared?.();
      if (start && this.stage.contains(start) && start !== end) this.callbacks.onError?.(new Error('请在单页内选择文字后添加批注。'));
      return;
    }
    const pageIndex=Number(start.dataset.pageIndex),range=selection.getRangeAt(0);
    const rects=selectionRects(this.pages[pageIndex],range);
    if(rects.length)this.callbacks.onSelection?.({pageIndex,rects,quote:range.toString().trim()});
    else this.callbacks.onSelectionCleared?.();
  }

  renderAnnotations(pageIndex = null, changedNote = null) {
    this.paintSourceAnnotations(pageIndex,changedNote);
    this.translation.setNotes(this.annotations,pageIndex,changedNote);
  }

  paintSourceAnnotations(pageIndex, changedNote = null) {
    const families=changedNote?new Set():null;
    let insertBefore=null;
    const pages=pageIndex===null?this.pages:[this.pages[pageIndex]].filter(Boolean);
    for (const p of pages){
      if(!changedNote)p.pendingMarks=false;
      if(!p.marks?.childElementCount)continue;
      if(changedNote){
        const old=[...p.marks.querySelectorAll('.pdf-annotation[data-id="'+CSS.escape(changedNote.id)+'"]')];
        insertBefore=old.at(-1)?.nextSibling||null;
        for(const mark of old){if(mark.dataset.paintFamily)families.add(mark.dataset.paintFamily);mark.remove();}
        this.inkNodes.delete(changedNote.id);
      }else{
        for(const svg of p.marks.querySelectorAll('.pdf-ink'))this.inkNodes.delete(svg.dataset.id);
        p.marks.replaceChildren();
      }
    }
    for (const note of changedNote?[changedNote]:this.annotations) {
      if(pageIndex!==null && note.pageIndex!==pageIndex)continue;
      if (note.type === 'image' || note.type === 'text' || note.type === 'link') continue; // Independent objects have no PDF mark.
      const p = this.pages[note.pageIndex];
      if (!p) continue;
      // Do not allocate the unseen pages of a long book just for their marks.
      // A flag (rather than cached note objects) lets edits and undo made
      // before the first visit take effect when the page enters the window.
      if(!p.el){p.pendingMarks=true;continue;}
      if (note.type === 'ink') {
        this.renderInkChanges(new Map([[note.id,note]]),false);
      } else {
        let rects = note.rects || [], directions = [], metrics = [];
        if (note.type === 'highlight') {
          const key=highlightGeometryKey(note),cached=p.highlightGeometry.get(note.id);
          if(cached?.key===key && (!p.words || cached.textVersion===p.textVersion)){rects=cached.rects;directions=cached.directions;metrics=cached.metrics||[];cached.source=note.rects;}
          else if (p.words) {
            const geometry=highlightTextGeometry(rects,p.words,[p.geometry.width,p.geometry.height]);
            rects=geometry.map(item=>textDecorationRect(item.rect,note.style,item.direction,[p.geometry.width,p.geometry.height],item));directions=geometry.map(item=>item.direction);
            metrics=geometry.map(({baseline,fontSize})=>({baseline,fontSize}));
            p.highlightGeometry.set(note.id,{key,rects,directions,metrics,textVersion:p.textVersion,source:note.rects,style:note.style||'light'});
          }else p.highlightGeometry.delete(note.id);
        }
        const sourceOnly = note.ai === true && isSourceOnlyMark(note);
        for (const [index,rect] of rects.entries()) {
        const mark = document.createElement('div');
        mark.className = `pdf-annotation pdf-mark pdf-mark-${note.type || 'highlight'} pdf-mark-${note.style || 'light'}`;
        if(note.ai===true){mark.classList.add('ai-mark');if(this.currentAiMembers?.has(note.id))mark.classList.add('ai-current');}
        if(sourceOnly)mark.classList.add('ai-source-only');
        mark.dataset.id = note.id; mark.style.setProperty('--mark-color', note.color || '#f6ce60');
        mark.title = note.quote || '查看批注'; position(mark, rect);
        if (note.type === 'image' && note.assetId) {
          const img = document.createElement('img'); img.src = `/api/assets/${encodeURIComponent(note.assetId)}`;
          if(note.stretchImage)img.style.objectFit='fill';
          img.alt = note.quote || '图片批注'; img.draggable = false; mark.append(img);
        }
        p.marks.insertBefore(mark,insertBefore);applyHighlight(mark,note,rect,p,directions[index],metrics[index]);
        if(mark.dataset.paintFamily)families?.add(mark.dataset.paintFamily);
      }
      }
    }
    for(const p of pages)if(p.marks?.childElementCount&&(!families||families.size))finalizeHighlights(p,families);
  }

  sourceHits(pageIndex,x,y,screenWidth) {
    const geometry=this.pages[pageIndex]?.geometry;
    if(!geometry||!screenWidth||this.cleanReading||this.isTranslatedPage(pageIndex))return [];
    return this.annotations.filter(note=>note.pageIndex===pageIndex && (note.type==='ink'
      ? !note.inkOnly && inkHit(note,geometry,[[x,y]],2*geometry.width/screenWidth)
      : (note.type==='highlight'||note.type==='region') && this.getAnnotationRects(note)?.some(([rx,ry,rw,rh])=>
        x>=rx&&x<=rx+rw&&y>=ry&&y<=ry+rh))).reverse();
  }

  commitInkChanges(notes,changes,pages) {
    this.annotations=notes;
    this.callbacks.onMinimapNotes?.(pages);
    // Projected pages may be detached. Update their index without tearing
    // down the text and highlights on the currently visible pages.
    this.translation.indexNotes(notes,pages);
    this.renderInkChanges(changes);
  }

  /** Ink previews update only their SVGs; PDF highlights and text stay mounted. */
  renderInkChanges(changes,project=true) {
    if(project)this.translation.updateInk(changes);
    for(const [id,note] of changes){
      let svg=this.inkNodes.get(id);
      const p=note&&this.pages[note.pageIndex];
      if(!p||note.type!=='ink'){svg?.remove();this.inkNodes.delete(id);continue;}
      this.sourceSurface(p);
      if(!svg){svg=document.createElementNS(svgNS,'svg');svg.classList.add('pdf-ink','pdf-annotation');svg.dataset.id=id;this.inkNodes.set(id,svg);}
      svg.dataset.inkOnly=String(note.inkOnly===true);
      svg.setAttribute('viewBox',`0 0 ${p.geometry.width} ${p.geometry.height}`);
      svg.setAttribute('preserveAspectRatio','none');
      updateInk(svg,note,p.geometry,this.color);
      if(svg.parentElement!==p.marks)p.marks.append(svg);
    }
  }

  pointerDown(e) {
    if ((this.tool !== 'region' && this.tool !== 'pen') || e.button !== 0 || e.isPrimary === false) return;
    if (e.target.closest('button, a, input, textarea, [contenteditable="true"]')) return;
    const el = e.target.closest('.pdf-page');
    if (!el || !this.stage.contains(el)) return;
    if(this.gesture?.straight){
      e.preventDefault();
      if(!e.shiftKey){this.finishStraightPen();return;}
      const g=this.gesture,rect=readingBounds(g.page.el);
      try{
        g.penPath.add([clamp((readingPointer(e).clientX-rect.left)/rect.width),clamp((readingPointer(e).clientY-rect.top)/rect.height)]);
        this.schedulePenPreview(g);
      }catch(error){this.cancelGesture();this.callbacks.onError?.(error);}
      return;
    }
    if(this.callbacks.beforeGesture?.()===false)return;
    e.preventDefault();
    const page = this.pages[Number(el.dataset.pageIndex)], rect = readingBounds(el);
    const point = [clamp((readingPointer(e).clientX - rect.left) / rect.width), clamp((readingPointer(e).clientY - rect.top) / rect.height)];
    const preview = document.createElement('div'); preview.className = 'pdf-gesture-preview'; preview.style.setProperty('--mark-color', this.color);
    const straight=this.tool==='pen'&&e.shiftKey;
    let penPath=null,penLine=null;
    if (this.tool === 'pen') {
      penPath = straight ? createStraightPenPath(point, page.geometry) : createPenPath(point, page.geometry, {
        width: rect.width, height: rect.height, pen: e.pointerType === 'pen', pixelRatio:window.devicePixelRatio,
      });
      const svg = document.createElementNS(svgNS, 'svg'); svg.setAttribute('viewBox', `0 0 ${page.geometry.width} ${page.geometry.height}`); svg.setAttribute('preserveAspectRatio', 'none');
      penLine=document.createElementNS(svgNS,'path');penLine.setAttribute('d',penPath.preview());penLine.setAttribute('fill','none');penLine.setAttribute('stroke',this.color);penLine.setAttribute('stroke-width',this.penWidth);penLine.setAttribute('stroke-linecap','round');penLine.setAttribute('stroke-linejoin','round');svg.append(penLine);preview.append(svg);
    }
    page.el.append(preview);
    this.gesture = { pointerId: e.pointerId, page, points: [point], preview, penPath,penLine,penFrame:0,straight,tool: this.tool, color:this.color, width:this.penWidth,inkOnly:this.tool==='pen'&&this.callbacks.getInkOnly?.()===true };
    if(!straight)this.container.setPointerCapture(e.pointerId);
  }

  schedulePenPreview(g) {
    if(!g.penFrame)g.penFrame=requestAnimationFrame(()=>{
      g.penFrame=0;if(this.gesture===g)g.penLine.setAttribute('d',g.penPath.preview());
    });
  }

  finishStraightPen() {
    const g=this.gesture;
    if(!g?.straight)return;
    const points=g.penPath.finish();
    if(points.length<2){this.cancelGesture();return;}
    this.commitGesture(g,points);
  }

  pointerMove(e) {
    const g = this.gesture;
    if (!g || g.pointerId !== e.pointerId) return;
    e.preventDefault();
    const rect = readingBounds(g.page.el);
    if(g.straight){
      if(!e.shiftKey){this.finishStraightPen();return;}
      g.penPath.hover([clamp((readingPointer(e).clientX-rect.left)/rect.width),clamp((readingPointer(e).clientY-rect.top)/rect.height)]);
      this.schedulePenPreview(g);return;
    }
    if (g.tool === 'pen') {
      // Preserve every hardware sample even when the browser dispatches only
      // one pointermove per frame. Only the SVG update is coalesced, not input.
      try{
        const samples=e.getCoalescedEvents?.()||[];
        for(const sample of [...samples,e]){
          if(Number.isFinite(readingPointer(sample).clientX)&&Number.isFinite(readingPointer(sample).clientY))
            g.penPath.add([clamp((readingPointer(sample).clientX-rect.left)/rect.width),clamp((readingPointer(sample).clientY-rect.top)/rect.height)]);
        }
        this.schedulePenPreview(g);
      }catch(error){this.cancelGesture();this.callbacks.onError?.(error);}
    } else {
      g.points[1]=[clamp((readingPointer(e).clientX-rect.left)/rect.width),clamp((readingPointer(e).clientY-rect.top)/rect.height)];
      position(g.preview,boundsForPoints(g.points,0));
    }
  }

  pointerUp(e) {
    const g = this.gesture;
    if (!g || g.pointerId !== e.pointerId) return;
    if(g.straight){if(!e.shiftKey)this.finishStraightPen();return;}
    this.pointerMove(e);
    if(this.gesture!==g)return;
    let points = g.points, bezierKnots;
    try{if(g.penPath)({points, bezierKnots} = g.penPath.finishStroke());}
    catch(error){this.cancelGesture();this.callbacks.onError?.(error);return;}
    this.commitGesture(g,points,bezierKnots);
  }

  commitGesture(g,points,bezierKnots) {
    if(this.gesture!==g)return;
    const rect = boundsForPoints(points);
    const tooSmall = rect[2] * g.page.geometry.width * g.page.scale < 4 && rect[3] * g.page.geometry.height * g.page.scale < 4;
    this.cancelGesture();
    // Separate clicks already distinguish a deliberate short line from a tap.
    if (tooSmall && !g.straight) return;
    const note = { type: g.tool === 'pen' ? 'ink' : g.tool, pageIndex: g.page.index, rects: [rect], color: g.color, quote: g.tool === 'pen' ? '手写批注' : '区域批注' };
    if (g.tool === 'pen') {
      const stroke = {points, color: g.color, width: g.width};
      if (bezierKnots?.length > 2) stroke.bezierKnots = bezierKnots;
      note.strokes = [stroke];
      if(g.inkOnly){note.inkOnly=true;note.quote='';}
    }
    this.callbacks.onCreateAnnotation?.(note);
  }

  cancelGesture() {
    const g = this.gesture;
    this.gesture = null;
    if (!g) return;
    if(g.penFrame)cancelAnimationFrame(g.penFrame);
    g.preview.remove();
    if (this.container.hasPointerCapture(g.pointerId)) this.container.releasePointerCapture(g.pointerId);
  }

  scrollToPage(index) {
    const p = this.pages[clamp(Math.trunc(index), 0, Math.max(0, this.pages.length - 1))];
    if (!p) return;
    const cr = this.getViewportRect(), pr = this.getPageClientRect(p.index);
    this.scrollContainer.scrollTop += (pr.top - cr.top - 34) / this.scrollRatio();
    if(pr.left<cr.left || pr.right>cr.right)this.scrollContainer.scrollLeft+=(pr.left-cr.left)/this.scrollRatio();
    this.currentPage=p.index;this.callbacks.onPageChange?.(p.index);
    this.schedule();
  }
  scrollToAnnotation(note) {
    const p = this.pages[note.pageIndex], r = note.rects?.[0];
    if (!p) return;
    const cr = this.getViewportRect(), pr = this.getPageClientRect(p.index);
    this.scrollContainer.scrollTop += (pr.top + (r ? r[1] + r[3] / 2 : .1) * pr.height - cr.top - cr.height / 2) / this.scrollRatio();
    if (r) this.scrollContainer.scrollLeft += (pr.left + (r[0] + r[2] / 2) * pr.width - cr.left - cr.width / 2) / this.scrollRatio();
    this.schedule();
  }
  getPageClientRect(index) {
    const page=this.pages[index];
    if(!page?.layoutBox)return null;
    if(page.el?.isConnected)return readingBounds(page.el);
    const stage=readingBounds(this.stage),box=page.layoutBox;
    const unit=this.callbacks.contentScale?.() || stage.width/this.stage.offsetWidth || 1;
    return new DOMRect(stage.left+box.left*unit,stage.top+box.top*unit,box.width*unit,box.height*unit);
  }
  getAnnotationRects(note) {
    const cached = note.type==='highlight' && this.pages[note.pageIndex]?.highlightGeometry?.get(note.id);
    return cached?.source===note.rects && cached.style===(note.style||'light') ? cached.rects : note.rects || [];
  }
  getAnchorClientRect(note) {
    const p = this.getPageClientRect(note.pageIndex), rects = this.getAnnotationRects(note);
    if (!p || !rects.length) return null;
    return visibleAnchorRect(rects, p, this.getViewportRect());
  }
  touch(key) { const e = this.cache.get(key); if (e) { this.cache.delete(key); this.cache.set(key, e); } }
  deleteTile(key) {
    const e = this.cache.get(key);
    if (!e) return;
    this.cameraPages.pending.delete(e);
    e.img.remove(); URL.revokeObjectURL(e.url); e.page.tiles.delete(key); this.cache.delete(key);
  }
  trimCache() {
    let bytes=this.tileBytes();
    this.cardPreviews?.trim(CACHE_BYTES-bytes-this.tabPreviews.bytes-this.cameraPages.bytes-this.minimapPages.bytes);
    const budget=this.pageBudget();
    this.minimapPages.trim(budget-bytes-this.tabPreviews.bytes-this.cameraPages.bytes,item=>this.minimapPages.isVisible(item));
    for (const [key, e] of this.cache) {
      if (bytes + this.tabPreviews.bytes + this.cameraPages.bytes + this.minimapPages.bytes <= budget && this.cache.size <= this.cacheTileLimit) break;
      if (e.page.wanted.has(key)) continue;
      bytes -= e.bytes; this.deleteTile(key);
    }
    this.cameraPages.trim(budget-bytes-this.tabPreviews.bytes-this.minimapPages.bytes);
    this.tabPreviews.trim(budget-bytes-this.cameraPages.bytes-this.minimapPages.bytes);
    // Discard stale reader tiles and inactive previews before visible miniatures.
    this.minimapPages.trim(budget-bytes-this.tabPreviews.bytes-this.cameraPages.bytes);
  }
  releasePage(p, keepCachedTiles=false) {
    if(p.revision)this.translation.release(p);
    if(p.search.firstChild)p.search.replaceChildren();p.searchVersion=-1;
    if (!p.wanted.size && (keepCachedTiles || !p.tiles.size) && !p.textController && !p.textLoaded && !p.text.firstChild) return;
    p.wanted.clear();
    if (!keepCachedTiles) for (const key of p.tiles.keys()) this.deleteTile(key);
    this.releaseText(p);
  }
  releaseText(p) {
    if(!p.textController&&!p.textLoaded&&!p.words&&!p.text.firstChild)return;
    p.textController?.abort(); p.textController = null;
    // Keep at most the active original page's selection layer, even when a
    // toolbar control temporarily owns native focus during overview or a pan.
    if (!p.revision && this.callbacks.hasTextSelection?.(p.index)) return;
    const selection = window.getSelection();
    if (selection?.isCollapsed !== false || !selection.anchorNode || (!p.text.contains(selection.anchorNode)&&
      !(p.revision&&p.text.firstChild&&selection.containsNode(p.text,true)))) {
      this.textSelection.release(p);
      if (p.text.firstChild) p.text.replaceChildren();
      p.textLoaded = false;
      p.words = null;
    }
  }
  abortAll(includeText = true) {
    for (const job of this.pending.values()) job.controller.abort();
    this.pending.clear(); this.queue = [];
    if (includeText) for(const p of this.residentSurfaces){p.textController?.abort();p.textController=null;}
  }
  clearCache() { this.minimapPages.trim(0);this.cameraPages.clear();for (const key of this.cache.keys()) this.deleteTile(key); }
  unload() {
    this.textSelection.reset();
    cancelAnimationFrame(this.firstMarksFrame);this.firstMarksFrame=0;
    clearTimeout(this.zoomPlanTimer);this.zoomPlanTimer=0;
    this.pdfLinks.forget();
    this.cancelSelectionRead();
    this.tabPreviews.detach(this.document?.id);
    this.generation++;
    this.interactiveZoom=false;
    this.cancelGesture(); this.abortAll(); this.clearCache();
    this.clearTranslationView();
    this.residentSurfaces.clear();
    if (this.frame) cancelAnimationFrame(this.frame);
    this.frame = 0; this.pages = []; this.rows = []; this.annotations = []; this.document = null;this.inkNodes.clear();
    this.searchMatches.clear();this.searchInput=null;this.searchLength=0;this.searchSelected=-1;this.searchVersion++;
    this.activePages = new Set(); this.pageWindow.clear(); this.retiredSurfaces.clear(); this.stage.replaceChildren(); this.stage.style.height = '0px';
    this.callbacks.onLayout?.(0);
  }
  destroy() {
    this.textSelection.destroy();
    cancelAnimationFrame(this.firstMarksFrame);this.firstMarksFrame=0;
    clearTimeout(this.zoomPlanTimer);this.zoomPlanTimer=0;
    this.pdfLinks.destroy();
    this.cancelSelectionRead();
    for(const id of this.tabPreviews.tabs.keys())this.tabPreviews.forget(id);
    clearTimeout(this.scrollIdle);this.scrollIdle=0;
    this.destroyed = true; this.generation++;
    this.cancelGesture(); this.abortAll(); this.clearCache(); this.resizeObserver.disconnect();
    this.clearTranslationView();
    this.residentSurfaces.clear();
    if (this.frame) cancelAnimationFrame(this.frame);
    this.scrollContainer.removeEventListener('scroll', this.onScroll);
    this.container.removeEventListener('pointerdown', this.onPointerDown);
    this.container.removeEventListener('pointermove', this.onPointerMove);
    this.container.removeEventListener('pointerup', this.onPointerUp);
    this.container.removeEventListener('pointercancel', this.onPointerCancel);
    this.container.removeEventListener('lostpointercapture', this.onPointerCancel);
    this.container.removeEventListener('click', this.onAnnotationClick);
    this.container.removeEventListener('click', this.onRetryClick);
    window.removeEventListener('online', this.onOnline);
    document.removeEventListener('pointerup', this.onSelectionEnd);
    document.removeEventListener('pointerdown', this.onOutsidePenClick, true);
    document.removeEventListener('keydown', this.onPenKeyDown);
    document.removeEventListener('keyup', this.onKeyUp);
    this.pageWindow.clear();this.retiredSurfaces.clear();
    this.stage.remove(); this.eraserInput.remove(); this.pages = []; this.rows = []; this.document = null;this.inkNodes.clear();
  }
}
