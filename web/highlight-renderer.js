import {highlightRule} from './leaf-highlight.js';

// Filter the PDF pixels, never substitute OCR/text-layer glyphs.
// Per channel: output = slope * source + ink * (1 - slope).
// This fixes the selected ink color; black is multiply and white is screen.
// https://www.w3.org/TR/filter-effects-1/#feComponentTransferElement
const NS = 'http://www.w3.org/2000/svg';
const WAVE_SCALE = 0.66;
const WAVE_BEND = 1.4 * WAVE_SCALE;
let serial = 0;
const rgb = hex => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255);
const valid = color => /^#[\da-f]{6}$/i.test(color || '');

export function textDecorationRect(rect, style, direction = [1,0], size = [1,1], metrics = null) {
  if(!['underline','wave','double','dotted','dashed','del'].includes(style))return rect;
  const axis=Math.abs(direction[0])>=Math.abs(direction[1])?0:1,cross=1-axis;
  const positive=axis===0?direction[0]>=0:direction[1]<0;
  if (Array.isArray(metrics?.baseline) && Number.isFinite(metrics.baseline[cross]) && Number.isFinite(metrics.fontSize) && metrics.fontSize>0) {
    const sign=positive?1:-1, offset=(style==='del'?-.3:.1)*metrics.fontSize;
    const center=metrics.baseline[cross]+sign*offset/size[cross];
    const pad=(style==='wave'?2.6:style==='double'?3:1.5)/size[cross], result=[...rect];
    const start=Math.max(0,Math.min(rect[cross],center-pad));
    const end=Math.min(1,Math.max(rect[cross]+rect[cross+2],center+pad));
    result[cross]=start;result[cross+2]=end-start;return result;
  }
  if(style!=='wave')return rect;
  const extra=2.4/size[cross],result=[...rect];
  // Keep the wave below descenders, while sharing its full box with selection,
  // hit testing and connector geometry. This extension is never persisted.
  const start=Math.max(0,rect[cross]-(positive?0:extra));
  const end=Math.min(1,rect[cross]+rect[cross+2]+(positive?extra:0));
  result[cross]=start;result[cross+2]=end-start;return result;
}

export function highlightTransfer(color, textColor) {
  const tint = rgb(valid(color) ? color : '#c0ffb8');
  const ink = rgb(valid(textColor) ? textColor : '#000000');
  const light = ink[0] * .2126 + ink[1] * .7152 + ink[2] * .0722 > .5;
  return ink.map((channel, i) => {
    const slope = 1 - .42 * (light ? tint[i] : 1 - tint[i]);
    return { slope, intercept: channel * (1 - slope) };
  });
}

export function textRecolorTransfer(color, textColor) {
  const tint=rgb(valid(color)?color:'#000000'),ink=rgb(valid(textColor)?textColor:'#000000');
  const light=ink[0]*.2126+ink[1]*.7152+ink[2]*.0722>.5;
  return tint.map((value,i)=>light
    ? {slope:value/Math.max(.001,ink[i]),intercept:0}
    : {slope:(1-value)/Math.max(.001,1-ink[i]),intercept:1-(1-value)/Math.max(.001,1-ink[i])});
}

let sampleContext;
function automaticInk(page, rect) {
  // A tiny sample of already decoded visible tiles is enough to distinguish
  // light paper from a dark slide. No full-page bitmap or text rasterization.
  if (!page.tiles.size) return '#000000';
  if (!sampleContext) {
    const scratch=document.createElement('canvas'); scratch.width=16; scratch.height=16;
    sampleContext=scratch.getContext('2d',{willReadFrequently:true});
  }
  const context = sampleContext;
  const luminances = [];
  for (const tile of page.tiles.values()) {
    const {img}=tile, t=tile.rect;
    const left = Math.max(t[0], rect[0]), top = Math.max(t[1], rect[1]);
    const right = Math.min(t[0] + t[2], rect[0] + rect[2]), bottom = Math.min(t[1] + t[3], rect[1] + rect[3]);
    if (right <= left || bottom <= top || !img.naturalWidth) continue;
    context.clearRect(0, 0, 16, 16);
    context.drawImage(img, (left-t[0])/t[2]*img.naturalWidth, (top-t[1])/t[3]*img.naturalHeight,
      (right-left)/t[2]*img.naturalWidth, (bottom-top)/t[3]*img.naturalHeight, 0, 0, 16, 16);
    const pixels = context.getImageData(0, 0, 16, 16).data;
    for (let i = 0; i < pixels.length; i += 4) if (pixels[i+3]) luminances.push((pixels[i]*.2126+pixels[i+1]*.7152+pixels[i+2]*.0722)/255);
  }
  if (!luminances.length) return '#000000';
  luminances.sort((a,b) => a-b);
  return luminances[Math.floor(luminances.length / 2)] < .45 ? '#ffffff' : '#000000';
}

// Pattern geometry is in page points, along the reading direction before rotation.
export function setUnderlinePattern(path, style, length, center, thickness) {
  const dotted = style === 'dotted';
  const stroke = dotted ? Math.min(thickness, length) : thickness;
  const radius = stroke / 2;
  // Extend the dashed path beyond its clip so a moving edge reveals even part of a cap.
  path.setAttribute('d', `M${radius} ${center} H${dotted ? length - radius : length + radius}`);
  path.setAttribute('stroke-width', String(stroke));
  path.setAttribute('stroke-linecap', 'round');
  if (dotted) {
    if (length > stroke) path.setAttribute('stroke-dasharray', `0 ${2 * stroke}`);
  } else {
    // Half the original (@153) period. Round caps add one stroke width to the visible dash.
    const visibleDash = 1.5 * stroke;
    path.setAttribute('stroke-dasharray', `${visibleDash - stroke} ${visibleDash + stroke}`);
  }
}

function decoration(mark, note, rect, page, direction, metrics) {
  // LeafNote source rule: text-decoration-line:underline;
  // text-decoration-thickness:2px;text-decoration-skip-ink:none; with
  // text-decoration-style:solid|wavy|double|dotted. PDF bitmap glyphs have
  // no CSS text baseline, so draw equivalent page-point geometry instead.
  const width = rect[2] * page.geometry.width, height = rect[3] * page.geometry.height;
  const angle = Math.round(Math.atan2(direction[1], direction[0]) / (Math.PI / 2)) * 90;
  const vertical = Math.abs(angle) === 90, length = vertical ? height : width, cross = vertical ? width : height;
  if (!(length > 0 && cross > 0)) return;
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('class', 'pdf-text-decoration'); svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
  svg.setAttribute('preserveAspectRatio', 'none'); svg.setAttribute('aria-hidden', 'true');
  const group = document.createElementNS(NS, 'g');
  if (angle === 90) group.setAttribute('transform', `translate(${width} 0) rotate(90)`);
  else if (angle === -90) group.setAttribute('transform', `translate(0 ${height}) rotate(-90)`);
  else if (Math.abs(angle) === 180) group.setAttribute('transform', `translate(${width} ${height}) rotate(180)`);
  const color = valid(note.color) ? note.color : '#c0ffb8';
  const rule=document.createElement('span').style;
  rule.cssText=highlightRule(note.style==='underline'?'bold':note.style,color,'#000000');
  const wave = note.style === 'wave';
  const stroke=(parseFloat(rule.textDecorationThickness)||2)*.75*(wave?WAVE_SCALE:1);
  // A cubic half-wave reaches 3/4 of its control-point offset. Leave room for the trough and stroke.
  const inset = wave ? Math.min(cross / 2, .75 * WAVE_BEND + stroke / 2) : .75;
  let center=cross-inset;
  if (Array.isArray(metrics?.baseline) && Number.isFinite(metrics.baseline[vertical?0:1]) && Number.isFinite(metrics.fontSize) && metrics.fontSize>0) {
    const c=vertical?0:1, dimension=vertical?page.geometry.width:page.geometry.height;
    const positive=vertical?angle<0:angle===0;
    const physical=(metrics.baseline[c]-rect[c])*dimension;
    center=(positive?physical:cross-physical)+(note.style==='del'?-.3:.1)*metrics.fontSize;
  }
  if (wave) {
    // A single path has no pattern-tile raster seams at fractional scales.
    const curve = document.createElementNS(NS, 'path'), period=Math.max(6*WAVE_SCALE,length/4096), half=period/2;
    let d=`M0 ${center}`;
    const cycles = Math.ceil(length / period);
    for(let i=0; i<cycles; i++) {
      const x = i * period;
      d+=` C${x+period/6} ${center-WAVE_BEND} ${x+period/3} ${center-WAVE_BEND} ${x+half} ${center}`;
      d+=` S${x+period*5/6} ${center+WAVE_BEND} ${x+period} ${center}`;
    }
    curve.setAttribute('d',d);
    curve.setAttribute('fill', 'none'); curve.setAttribute('stroke', color); curve.setAttribute('stroke-width', String(stroke));
    group.append(curve);
  } else {
    const line = document.createElementNS(NS, 'path');
    line.setAttribute('stroke', color); line.setAttribute('stroke-width', String(stroke));
    if(note.style==='dotted'||note.style==='dashed')setUnderlinePattern(line,note.style,length,center,stroke);
    else line.setAttribute('d', `M0 ${center} H${length}${note.style==='double'?` M0 ${center+2.25} H${length}`:''}`);
    group.append(line);
  }
  svg.append(group); mark.append(svg);
}

export function applyHighlight(mark, note, rect, page, direction = [1, 0], metrics = null) {
  if(note.type==='highlight')mark.dataset.paintFamily=(note.style||'light')+':'+(note.color||'');
  if (note.type === 'highlight' && ['wave', 'underline','double','dotted','dashed','del'].includes(note.style)) {
    mark.decoration={note,rect,page,direction,metrics};
    decoration(mark, note, rect, page, direction, metrics); return;
  }
  if (note.type !== 'highlight' || !['light','marker','textColor'].includes(note.style || 'light')) return;
  mark.highlight = {note, rect, page};
  const ink = valid(note.textColor) ? note.textColor.toLowerCase() : automaticInk(page, rect);
  const key = `${note.style}:${note.color}:${ink}`;
  if (mark.dataset.highlightKey === key) return;
  mark.dataset.highlightKey = key; mark.dataset.resolvedTextColor = ink;
  let svg = mark.querySelector('svg');
  if (!svg) {
    svg = document.createElementNS(NS, 'svg'); svg.setAttribute('width','0'); svg.setAttribute('height','0');
    svg.setAttribute('aria-hidden','true'); svg.style.position = 'absolute';
    mark.append(svg);
  }
  const filter = document.createElementNS(NS, 'filter'); filter.id = `pdf-ink-filter-${++serial}`;
  filter.setAttribute('color-interpolation-filters','sRGB');
  const transfer = document.createElementNS(NS, 'feComponentTransfer');
  const channels=note.style==='textColor'
    ? textRecolorTransfer(note.color,ink)
    : highlightTransfer(note.color, ink).map(value=>note.style==='marker'?{slope:1-(1-value.slope)*1.55,intercept:value.intercept*1.55}:value);
  channels.forEach(({slope, intercept}, i) => {
    const channel = document.createElementNS(NS, ['feFuncR','feFuncG','feFuncB'][i]);
    channel.setAttribute('type','linear'); channel.setAttribute('slope',slope); channel.setAttribute('intercept',intercept); transfer.append(channel);
  });
  filter.append(transfer); svg.replaceChildren(filter);
  mark.style.background = 'transparent'; mark.style.mixBlendMode = 'normal';
  mark.style.backdropFilter = `url("#${filter.id}")`;
}

export function refreshHighlights(page,tileRect) {
  const changed=new Set();
  for (const mark of page.marks.querySelectorAll('.pdf-mark-highlight')) {
    const info=mark.highlight;
    if (!info || valid(info.note.textColor)) continue;
    const [x,y,w,h]=info.rect;
    if (tileRect && (tileRect[0]>=x+w || tileRect[1]>=y+h || tileRect[0]+tileRect[2]<=x || tileRect[1]+tileRect[3]<=y)) continue;
    const previous=mark.dataset.highlightKey;
    applyHighlight(mark,info.note,info.rect,page);
    if (mark.dataset.highlightKey!==previous) changed.add(mark.dataset.paintFamily);
  }
  if (changed.size) finalizeHighlights(page,changed);
}

// HTML Highlight groups equal style/color ranges before painting. Preserve each
// mark for selection and hit testing, but filter their union only once.
export function finalizeHighlights(page,families=null) {
  const relevant=node=>!families||families.has(node.dataset.paintFamily);
  for(const group of page.marks.querySelectorAll('.pdf-highlight-group,.pdf-decoration-group'))if(relevant(group))group.remove();
  const marksOnPage=[...page.marks.querySelectorAll('.pdf-mark-highlight')].filter(relevant);
  const decorations=new Map();
  for(const mark of marksOnPage){
    const entry=mark.decoration;if(!entry)continue;
    const svg=mark.querySelector('svg.pdf-text-decoration');if(svg)svg.style.visibility='';
    const direction=entry.direction||[1,0],axis=Math.abs(direction[0])>=Math.abs(direction[1])?0:1,cross=1-axis;
    const metrics=entry.metrics,hasBaseline=Array.isArray(metrics?.baseline)&&Number.isFinite(metrics.baseline[cross])&&Number.isFinite(metrics.fontSize)&&metrics.fontSize>0;
    const round=n=>Math.round(n*1e8)/1e8;
    const alignment=hasBaseline?`b:${round(metrics.baseline[cross])}:${round(metrics.fontSize)}`:`r:${round(entry.rect[cross])}:${round(entry.rect[cross+2])}`;
    const key=`${entry.note.style}:${entry.note.color}:${direction[0]}:${direction[1]}:${alignment}`;
    if(!decorations.has(key))decorations.set(key,[]);
    decorations.get(key).push({mark,entry,axis});
  }
  for(const items of decorations.values()){
    items.sort((a,b)=>a.entry.rect[a.axis]-b.entry.rect[b.axis]);
    let cluster=[];
    const paint=()=>{
      if(cluster.length<2)return;
      const {entry,axis}=cluster[0],cross=1-axis;
      let start=Infinity,end=-Infinity,top=Infinity,bottom=-Infinity;
      for(const item of cluster){const r=item.entry.rect;start=Math.min(start,r[axis]);end=Math.max(end,r[axis]+r[axis+2]);top=Math.min(top,r[cross]);bottom=Math.max(bottom,r[cross]+r[cross+2]);}
      const rect=[];rect[axis]=start;rect[axis+2]=end-start;rect[cross]=top;rect[cross+2]=bottom-top;
      const group=document.createElement('div');group.className='pdf-decoration-group';group.dataset.paintFamily=cluster[0].mark.dataset.paintFamily;
      Object.assign(group.style,{position:'absolute',left:`${rect[0]*100}%`,top:`${rect[1]*100}%`,width:`${rect[2]*100}%`,height:`${rect[3]*100}%`,pointerEvents:'none',zIndex:'2'});
      decoration(group,entry.note,rect,page,entry.direction,entry.metrics);
      const first=cluster.map(x=>x.mark).reduce((a,b)=>a.compareDocumentPosition(b)&Node.DOCUMENT_POSITION_PRECEDING?b:a);
      page.marks.insertBefore(group,first);
      for(const item of cluster){const svg=item.mark.querySelector('svg.pdf-text-decoration');if(svg)svg.style.visibility='hidden';}
    };
    let end=-Infinity;
    for(const item of items){const r=item.entry.rect,start=r[item.axis];if(cluster.length&&start>end+1e-9){paint();cluster=[];end=-Infinity;}cluster.push(item);end=Math.max(end,start+r[item.axis+2]);}
    paint();
  }
  const groups=new Map();
  for (const mark of marksOnPage) {
    if(!mark.highlight || !mark.dataset.highlightKey)continue;
    const key=mark.dataset.highlightKey;
    if(!groups.has(key))groups.set(key,[]);
    groups.get(key).push(mark);
    mark.style.backdropFilter='none';
  }
  for(const marks of groups.values()) {
    const filter=marks[0].querySelector('filter');
    if(!filter)continue;
    const group=document.createElement('div');group.className='pdf-highlight-group';group.dataset.paintFamily=marks[0].dataset.paintFamily;
    let left=1,top=1,right=0,bottom=0;
    for(const mark of marks){const [x,y,w,h]=mark.highlight.rect;left=Math.min(left,x);top=Math.min(top,y);right=Math.max(right,x+w);bottom=Math.max(bottom,y+h);}
    const width=right-left,height=bottom-top;if(!(width>0&&height>0))continue;
    Object.assign(group.style,{position:'absolute',left:`${left*100}%`,top:`${top*100}%`,width:`${width*100}%`,height:`${height*100}%`,pointerEvents:'none',zIndex:'2',background:'transparent'});
    const svg=document.createElementNS(NS,'svg');svg.setAttribute('width','0');svg.setAttribute('height','0');svg.setAttribute('aria-hidden','true');svg.style.position='absolute';
    const defs=document.createElementNS(NS,'defs'), clip=document.createElementNS(NS,'clipPath');
    clip.id=`pdf-highlight-clip-${++serial}`;clip.setAttribute('clipPathUnits','objectBoundingBox');
    // Collapse coincident and overlapping rectangles on the same text line.
    // Separate SVG clip shapes at the same fractional edge rasterize
    // differently from their union in Chromium.
    const mergeAxis=(rects,axis)=>{
      const cross=1-axis,sorted=rects.sort((a,b)=>a[cross]-b[cross]||a[cross+2]-b[cross+2]||a[axis]-b[axis]),merged=[];
      for(const r of sorted){
        const last=merged.at(-1);
        if(last&&Math.abs(last[cross]-r[cross])<1e-9&&Math.abs(last[cross+2]-r[cross+2])<1e-9&&r[axis]<=last[axis]+last[axis+2]+1e-9)
          last[axis+2]=Math.max(last[axis]+last[axis+2],r[axis]+r[axis+2])-last[axis];
        else merged.push(r);
      }
      return merged;
    };
    const merged=mergeAxis(mergeAxis(marks.map(mark=>[...mark.highlight.rect]),0),1);
    for(const r of merged) {
      const box=document.createElementNS(NS,'rect');
      box.setAttribute('x',(r[0]-left)/width);box.setAttribute('y',(r[1]-top)/height);box.setAttribute('width',r[2]/width);box.setAttribute('height',r[3]/height);clip.append(box);
    }
    const shared=filter.cloneNode(true);shared.id=`pdf-ink-filter-${++serial}`;
    defs.append(clip,shared);svg.append(defs);group.append(svg);
    group.style.setProperty('--flight-mark-color',marks[0].highlight.note.color);
    group.style.clipPath=`url("#${clip.id}")`;group.style.backdropFilter=`url("#${shared.id}")`;
    page.marks.insertBefore(group,marks[0]);
  }
}
