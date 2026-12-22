import {readingBounds} from './view-rotation.js';
// Only rasterized PDF pixels are retained. Notes, text and controls always come
// from the live session and never enter these small, page-relative bitmaps.
const MAX_TABS = 4, MAX_BYTES = 8 * 1024 * 1024, PER_TAB = MAX_BYTES / MAX_TABS;

export class TabPreviews {
  constructor() { this.tabs = new Map(); this.bytes = 0; }

  forget(id, matches = () => true) {
    const keep = [];
    for (const part of this.tabs.get(id) || []) {
      if (!matches(part)) { keep.push(part); continue; }
      this.bytes -= part.canvas.width * part.canvas.height * 4;
      part.canvas.remove();
      part.canvas.width = part.canvas.height = 0;
    }
    if (keep.length) this.tabs.set(id, keep);
    else this.tabs.delete(id);
  }

  trim(limit) {
    while (this.tabs.size && this.bytes > limit) this.forget(this.tabs.keys().next().value);
  }

  detach(id) {
    for (const {canvas} of this.tabs.get(id) || []) canvas.remove();
  }

  capture(reader, available) {
    const id = reader.document?.id;
    if (!id) return;
    const regions = [];
    const originalView = reader.getViewportRect();
    const translatedView = reader.translation.mode !== 'off' && reader.getViewportRect(reader.translation.lane);
    for (const page of new Set(Array.from(reader.cache.values(), entry => entry.page))) {
      if (page.revision ? page.el.hidden : reader.isTranslatedPage(page.index)) continue;
      const view = page.revision ? translatedView : originalView;
      if (!view) continue;
      const box = readingBounds(page.el);
      const left = Math.max(view.left, box.left), top = Math.max(view.top, box.top);
      const width = Math.min(view.right, box.right) - left, height = Math.min(view.bottom, box.bottom) - top;
      if (width <= 0 || height <= 0) continue;
      const x = (left-box.left)/box.width, y = (top-box.top)/box.height;
      const w = width/box.width, h = height/box.height;
      const tiles = Array.from(page.tiles.values()).filter(t => {
        const [tx,ty,tw,th] = t.rect;
        return t.revision === page.revision && t.refined === !!page.refined &&
          tx < x+w && tx+tw > x && ty < y+h && ty+th > y;
      });
      if (tiles.length) {
        // Match the resting bitmap stack when different resolutions overlap.
        tiles.sort((a,b)=>Number(a.scale===page.nativeScale)-Number(b.scale===page.nativeScale) || a.scale-b.scale);
        regions.push({page, width, height, x, y, w, h, tiles});
      }
    }
    // Returning again before any tile arrives should keep the last good preview.
    if (!regions.length) return;
    const budget = Math.min(PER_TAB, available);
    if (budget < 4 * regions.length) return;
    const area = regions.reduce((sum, r) => sum + r.width*r.height, 0);
    const scale = Math.min(.65, Math.sqrt(budget / (4 * area)));
    this.forget(id);
    this.trim(Math.min(MAX_BYTES, available) - budget);
    if (this.tabs.size >= MAX_TABS) this.forget(this.tabs.keys().next().value);
    const parts = [];
    let remaining = budget;
    for (const {page,width,height,x,y,w,h,tiles} of regions) {
      const cw = Math.max(1, Math.floor(width*scale)), ch = Math.max(1, Math.floor(height*scale));
      if (cw*ch*4 > remaining) continue;
      const canvas = document.createElement('canvas');
      canvas.width = cw; canvas.height = ch; canvas.className = 'tab-preview';
      canvas.setAttribute('aria-hidden','true');
      Object.assign(canvas.style,{left:x*100+'%', top:y*100+'%', width:w*100+'%', height:h*100+'%'});
      try {
        // A tab snapshot is drawn once, then kept offscreen. Avoid opening a
        // GPU-backed canvas while the old compositor layers are being released.
        const ctx = canvas.getContext('2d', {willReadFrequently:true});
        if (!ctx || ctx.isContextLost?.()) continue;
        for (const {img,rect:[tx,ty,tw,th]} of tiles)
          ctx.drawImage(img,(tx-x)/w*cw,(ty-y)/h*ch,tw/w*cw,th/h*ch);
      } catch {
        // A discarded image or lost graphics context falls back to the target paper.
        canvas.width=canvas.height=0;
        continue;
      }
      parts.push({index:page.index, revision:page.revision, refined:!!page.refined, canvas});
      remaining -= cw*ch*4;
      this.bytes += cw*ch*4;
    }
    if (parts.length) this.tabs.set(id,parts);
  }

  attach(reader) {
    const id = reader.document.id, parts = this.tabs.get(id);
    if (!parts) return;
    this.tabs.delete(id); this.tabs.set(id,parts);
    for (const {index,revision,refined,canvas} of parts) {
      const page = (revision ? reader.translation.pages : reader.pages)[index];
      if (page && page.revision === revision) {
        if(revision)reader.translation.mount(page);
        else reader.sourceSurface(page);
        // A repaired layout is immutable for this document, page and revision.
        if (revision && refined) { page.refined=true; page.layoutChecked=true; }
        page.bitmap.prepend(canvas);
        page.preview = canvas;
      }
    }
  }
}
