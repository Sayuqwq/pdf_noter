export const minimapDefaults = Object.freeze({visible:true, side:'right', pinned:false, widthRatio:1/6});
export const minWidthRatio = 1/24, maxWidthRatio = 1/3;
const singlePageFraction = 0.5;
export const clamp = (value,min,max) => Math.max(min,Math.min(max,value));

// The reference column is measured before reserving the minimap itself.
export function panelWidth(available, ratio) {
  return Math.max(0,available) * singlePageFraction * clamp(ratio,minWidthRatio,maxWidthRatio);
}

export function panelWidthRatio(available, width) {
  const column = singlePageFraction * available;
  return column > 0 ? clamp(width/column,minWidthRatio,maxWidthRatio) : minWidthRatio;
}

export function mapGeometry({panelWidth, track, pageGroupWidth, dockedGroupWidth=pageGroupWidth, extent, viewport, zoom, top,
  paperHeight=extent/zoom, paperTrack=track, canvasToPanel=1}) {
  const range = Math.max(0,extent-viewport);
  // Follow overview zoom at no more than half the reading scale, even for a wide minimap.
  const miniatureWidth = Math.min(panelWidth, .5*zoom*dockedGroupWidth*Math.min(canvasToPanel,track/Math.max(1,viewport)));
  const scale = miniatureWidth/Math.max(1,pageGroupWidth);
  const factor = scale/zoom, height = viewport*factor;
  const paperExtent = paperHeight*scale;
  const overflow = Math.max(0,paperExtent-paperTrack);
  // On a stationary strip the frame follows the actual page coordinates.
  // Extra canvas reserved for notes or navigation has no miniature paper.
  const thumbRange = overflow ? range : Math.min(range,Math.max(0,paperHeight*zoom-viewport));
  const position = clamp(top,0,thumbRange), progress = thumbRange ? position/thumbRange : 0;
  const travel = overflow ? (range ? track-height : 0) : thumbRange*factor;
  const slider = progress*travel;
  const offset = clamp(position*factor-progress*(paperTrack-height),0,overflow);
  return {scale,miniatureWidth,factor,range,thumbRange,height,paperExtent,progress,travel,slider,offset,
    left:(panelWidth-miniatureWidth)/2};
}

export function firstMapRow(rows, y) {
  let lo=0,hi=rows.length;
  while(lo<hi) {
    const mid=(lo+hi)>>>1, row=rows[mid];
    if(row.top+row.height<=y)lo=mid+1;
    else hi=mid;
  }
  return lo;
}
