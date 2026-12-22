/** Move a bounded raster of the live sheet; final geometry remains in sheet units. */
export function createCameraSurface(surface, sheet, {start, end, center, w, h, width, height, base, layoutScale=1, follow=false, scrollport=null}) {
  const bounds = ({left, top, scale}) => {
    const x = (left - center(scale)) / scale, y = top / scale;
    return {left: x, top: y, right: x + w / scale, bottom: y + (scrollport?.height ?? h) / scale};
  };
  const first = bounds(start), last = bounds(end);
  const union = {left: Math.min(first.left,last.left), top: Math.min(first.top,last.top),
    right: Math.max(first.right,last.right), bottom: Math.max(first.bottom,last.bottom)};
  const minimum = Math.min(start.scale,end.scale);
  const peak = Math.max(start.scale,end.scale);
  const nearby = !follow && (union.right-union.left)*minimum <= 4*w && (union.bottom-union.top)*minimum <= 6*h;
  const travel=Math.abs((first.top+first.bottom-last.top-last.bottom)*minimum/2)/h;
  const clamp = (x, max) => Math.max(0,Math.min(max,x));
  let clip, raster, refineTimer=0, lastWheelView;
  const previous = {left: sheet.style.left, top: sheet.style.top, transform: sheet.style.transform};
  surface.classList.add('moving');
  function cover(rect, scale, exact=false) {
    const margin = nearby ? .05 : .16;
    clip = {left: clamp(rect.left-margin*w/scale,width), right: clamp(rect.right+margin*w/scale,width),
      top: clamp(rect.top-margin*h/scale,height), bottom: clamp(rect.bottom+margin*h/scale,height)};
    const cw = Math.max(1,clip.right-clip.left), ch = Math.max(1,clip.bottom-clip.top);
    // Bound the total backing area while retaining the endpoint resolution
    // for short flights. A moving wheel clip needs only its current scale.
    const areaBudget=travel>2 ? 2 : 4;
    raster = exact ? scale : nearby ? Math.min(peak,Math.sqrt(areaBudget*w*h/(cw*ch))) :
      2**(Math.ceil(Math.log2(scale)*2)/2);
    surface.style.width = cw*raster+'px';
    surface.style.height = ch*raster+'px';
    const transformScale=raster/layoutScale;
    sheet.style.left = -clip.left*raster+'px';
    sheet.style.top = -clip.top*raster+'px';
    sheet.style.transform = 'scale('+transformScale+')';
  }
  cover(nearby ? union : first, nearby ? minimum : start.scale);
  function transform({scale,left,top}) {
    const x = base.x+center(scale)-left+clip.left*scale;
    const y = base.y-top+clip.top*scale;
    return 'translate3d('+x+'px,'+y+'px,0) scale('+scale/raster+')';
  }
  return {
    get bounds(){return clip;},
    get rasterScale(){return raster;},
    get sweeping(){return !follow&&travel>2;},
    update(view) {
      if (!nearby) {
        const r = bounds(view);
        if (view.scale>raster*1.01 || view.scale<raster*.64 ||
            clamp(r.left,width)<clip.left || clamp(r.right,width)>clip.right ||
            clamp(r.top,height)<clip.top || clamp(r.bottom,height)>clip.bottom) cover(r,view.scale);
      }
      surface.style.transform=transform(view);
      const scaleChanged=follow&&lastWheelView?.scale!==view.scale;
      if(follow)lastWheelView=view;
      if(scaleChanged){
        clearTimeout(refineTimer);
        // When the user pauses between notches, remove the last fractional
        // resampling without waiting for gesture completion.
        if(raster!==view.scale)refineTimer=setTimeout(()=>{
          cover(bounds(lastWheelView),lastWheelView.scale,true);
          surface.style.transform=transform(lastWheelView);
        },90);
      }
    },
    finish() {
      clearTimeout(refineTimer);
      surface.classList.remove('moving');
      for (const name of ['width','height','transform']) surface.style.removeProperty(name);
      Object.assign(sheet.style,previous);
    }
  };
}
