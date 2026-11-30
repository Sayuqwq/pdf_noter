// Everything here is in logical sheet coordinates. PDF rotations are already
// reflected in PdfReader's layout boxes and the normalized section anchors.
const precise = n => Math.round(n * 1000) / 1000;

export function scopeSlices(scope, pages, {spread, sheetWidth, stageLeft, stageTop, canvasScale, minX=-Infinity,maxX=Infinity}) {
  const slices = [], lastByColumn=new Map();
  const {start,end} = scope;
  if (!start || !end || !pages[start.pageIndex] ||
      !(pages[end.pageIndex] || (end.pageIndex===pages.length && end.y===0))) return slices;
  for (let i=start.pageIndex; i<=Math.min(pages.length-1,end.pageIndex); i++) {
    const page=pages[i], box=page?.layoutBox;
    if (!box) continue;
    const from=i===start.pageIndex ? start.y : 0, to=i===end.pageIndex ? end.y : 1;
    if (!Number.isFinite(from) || !Number.isFinite(to) || to<=from) continue;
    const outset=Math.min(box.width*.08, 64/canvasScale);
    const paperLeft=stageLeft+box.left, top=stageTop+box.top;
    const left=spread && page.side===1 ? paperLeft : paperLeft-outset;
    const right=spread ? paperLeft+box.width+(page.side===1 ? outset : 0) : sheetWidth+outset;
    const rect={left:precise(Math.max(left,minX)),right:precise(Math.min(right,maxX)),top:precise(top+Math.max(0,from)*box.height),
      bottom:precise(top+Math.min(1,to)*box.height)};
    if(rect.bottom<=rect.top || rect.right<=rect.left)continue;
    const column=rect.left+','+rect.right, previous=lastByColumn.get(column);
    if(previous?.bottom===rect.top)previous.bottom=rect.bottom;
    else {slices.push(rect);lastByColumn.set(column,rect);}
  }
  return slices;
}

function union(intervals) {
  intervals.sort((a,b)=>a[0]-b[0]);
  const merged=[];
  for(const [lo,hi] of intervals) {
    const previous=merged.at(-1);
    if(previous && previous[1]>=lo)previous[1]=Math.max(hi,previous[1]);
    else merged.push([lo,hi]);
  }
  return merged;
}

function subtract(intervals, holes, visit) {
  let first=0;
  for(const [lo,hi] of intervals) {
    while(first<holes.length && holes[first][1]<=lo)first++;
    let pos=lo;
    for(let j=first;j<holes.length && holes[j][0]<hi;j++){
      const [a,b]=holes[j];
      if(pos<a)visit(pos,a);
      pos=Math.max(pos,b);
      if(pos>=hi)break;
    }
    if(pos<hi)visit(pos,hi);
  }
}

// The layout has at most two PDF columns. Sweep their x bands, merging spans
// before tracing edges, so there are no seams between covered pages or rows.
export function scopeContours(slices) {
  const edges=new Map();
  function edge(x,y,tx,ty){
    const key=x+','+y;
    if(!edges.has(key))edges.set(key,[]);
    edges.get(key).push([tx,ty]);
  }
  const xs=[...new Set(slices.flatMap(r=>[r.left,r.right]))].sort((a,b)=>a-b);
  let last=[];
  for(let i=0;i<xs.length;i++){
    const x=xs[i], next=xs[i+1];
    const current=next==null?[]:union(slices.filter(r=>r.left<=x&&r.right>=next).map(r=>[r.top,r.bottom]));
    subtract(current,last,(a,b)=>edge(x,b,x,a));
    subtract(last,current,(a,b)=>edge(x,a,x,b));
    for(const [a,b] of current){edge(x,a,next,a);edge(next,b,x,b);}
    last=current;
  }
  const loops=[];
  while(edges.size){
    const key=edges.keys().next().value;
    let [x,y]=key.split(',').map(Number), dx=0, dy=0;
    const points=[];
    do {
      points.push([x,y]);
      const k=x+','+y, choices=edges.get(k);
      // Two regions may touch at exactly one corner. Keep the occupied region
      // on our right instead of crossing from one contour into its neighbour.
      let index=choices.findIndex(([a,b])=>dx*(b-y)-dy*(a-x)>0);
      if(index<0)index=0;
      const [next]=choices.splice(index,1);
      if(!choices.length)edges.delete(k);
      dx=next[0]-x;dy=next[1]-y;[x,y]=next;
    } while(x+','+y!==key);
    const corners=points.filter(([cx,cy],i)=>{
      const [ax,ay]=points[(i-1+points.length)%points.length], [bx,by]=points[(i+1)%points.length];
      return !((ax===cx&&cx===bx)||(ay===cy&&cy===by));
    });
    if(corners.length>=4)loops.push(corners);
  }
  return loops;
}

export function roundedScopePath(contours,radius,clip) {
  function along(a,b,d) {
    const distance=Math.hypot(b[0]-a[0],b[1]-a[1]);
    return [precise(a[0]+(b[0]-a[0])*d/distance),precise(a[1]+(b[1]-a[1])*d/distance)];
  }
  return contours.map(corners=>{
    const sections=corners.map((p,i)=>{
      const prev=corners[(i-1+corners.length)%corners.length],next=corners[(i+1)%corners.length];
      const d=Math.min(radius, Math.hypot(p[0]-prev[0],p[1]-prev[1])/2,
        Math.hypot(p[0]-next[0],p[1]-next[1])/2);
      return {from:along(p,prev,d),p,to:along(p,next,d)};
    });
    if(!clip || corners.every(([x,y])=>x>=clip.left&&x<=clip.right&&y>=clip.top&&y<=clip.bottom))
      return sections.map((s,i)=>(i?'L':'M')+s.from+'Q'+s.p+' '+s.to).join('')+'Z';
    // Clip actual edges, never close the path against an artificial viewport
    // boundary. In the middle of a large empty rectangle there is no ink.
    let path='',last=null;
    function move(point){
      if(!last || last[0]!==point[0] || last[1]!==point[1])path+='M'+point;
    }
    function intersects(a,b){
      return Math.min(a[0],b[0])<=clip.right && Math.max(a[0],b[0])>=clip.left &&
        Math.min(a[1],b[1])<=clip.bottom && Math.max(a[1],b[1])>=clip.top;
    }
    const clamp=([x,y])=>[Math.max(clip.left,Math.min(clip.right,x)),Math.max(clip.top,Math.min(clip.bottom,y))];
    for(let i=0;i<sections.length;i++){
      const previous=sections[(i+sections.length-1)%sections.length],s=sections[i];
      if(intersects(previous.to,s.from)){
        move(clamp(previous.to));last=clamp(s.from);path+='L'+last;
      }
      if(intersects(s.from,s.to)){
        move(s.from);path+='Q'+s.p+' '+s.to;last=s.to;
      }
    }
    return path;
  }).join('');
}
