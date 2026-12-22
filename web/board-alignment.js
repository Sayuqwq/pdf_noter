import {boardEnvelope} from './board-geometry.js';

// Each entry's limits are legal displacements in the same units as its box.
// Shift an entire layout if a narrower member needs an inset at the lane edge.
export function alignmentOffsets(entries,mode,gap) {
  if(entries.length<2)return null;
  const boxes=entries.map(e=>e.box),bounds=boardEnvelope(boxes);
  const vertical=['top','bottom','gap','origins'].includes(mode);
  const axis=vertical?'y':'x', offsets=new Array(boxes.length);
  if(mode==='gap'||mode==='origins'){
    const ordered=boxes.map((box,i)=>({box,i})).sort((a,b)=>a.box.top-b.box.top||a.box.left-b.box.left||a.i-b.i);
    const first=ordered[0].box.top, step=(ordered.at(-1).box.top-first)/(ordered.length-1);
    let top=first;
    for(const [rank,{box,i}] of ordered.entries()){
      offsets[i]=(mode==='gap'?top:first+rank*step)-box.top;
      top+=box.bottom-box.top+gap;
    }
  }else{
    for(const [i,box] of boxes.entries()){
      if(mode==='center')offsets[i]=(bounds.left+bounds.right-box.left-box.right)/2;
      else if(['left','right','top','bottom'].includes(mode))offsets[i]=bounds[mode]-box[mode];
      else return null;
    }
  }
  let low=-Infinity,high=Infinity;
  for(const [i,entry] of entries.entries()){
    low=Math.max(low,(vertical?entry.minY:entry.minX)-offsets[i]);
    high=Math.min(high,(vertical?entry.maxY:entry.maxX)-offsets[i]);
  }
  if(low>high+0.000001)return null;
  const shift=Math.max(low,Math.min(high,0));
  return offsets.map(d=>({x:axis==='x'?d+shift:0,y:axis==='y'?d+shift:0}));
}

export const SNAP_DISTANCE=12; // screen CSS pixels
export const SNAP_REACH=96;    // maximum distance along a parallel edge
export const BOARD_GAP=1;      // persistent sheet units

// Compare like edges for alignment, and opposing edges for a one-unit gap.
// Nearby parallel edges win ties, regardless of document insertion order.
export function snapBoardBox(box,targets,scale,lock,limits,edges=null,travel=null) {
  const tolerance=SNAP_DISTANCE/scale,reach=SNAP_REACH/scale;
  const x={min:limits?limits.left-box.left:-Infinity,max:limits?limits.right-box.right:Infinity,best:null};
  const y={min:limits?limits.top-box.top:-Infinity,max:limits?limits.bottom-box.bottom:Infinity,best:null};
  function consider(axis,side,to,perpendicular,start,end) {
    if(edges && side!==edges.x && side!==edges.y)return;
    const from=box[side];
    const delta=to-from,distance=Math.abs(delta);
    const allowed=travel?.[side]||axis;
    if(distance>tolerance||delta<allowed.min-1e-6||delta>allowed.max+1e-6)return;
    const best=axis.best;
    if(best&&(distance>best.distance||
        distance===best.distance&&(perpendicular>best.perpendicular||
        perpendicular===best.perpendicular&&to>=best.line)))return;
    axis.best={delta,distance,perpendicular,line:to,start,end};
  }
  for(const t of targets){
    const acrossY=Math.max(0,box.top-t.bottom,t.top-box.bottom);
    const acrossX=Math.max(0,box.left-t.right,t.left-box.right);
    if(lock!=='y'&&acrossY<=reach){
      const start=Math.min(t.top,box.top),end=Math.max(t.bottom,box.bottom);
      consider(x,'left',t.left,acrossY,start,end);
      consider(x,'right',t.right,acrossY,start,end);
      if(acrossY<=tolerance){
        consider(x,'left',t.right+BOARD_GAP,acrossY,start,end);
        consider(x,'right',t.left-BOARD_GAP,acrossY,start,end);
      }
    }
    if(lock!=='x'&&acrossX<=reach){
      const start=Math.min(t.left,box.left),end=Math.max(t.right,box.right);
      consider(y,'top',t.top,acrossX,start,end);
      consider(y,'bottom',t.bottom,acrossX,start,end);
      if(acrossX<=tolerance){
        consider(y,'top',t.bottom+BOARD_GAP,acrossX,start,end);
        consider(y,'bottom',t.top-BOARD_GAP,acrossX,start,end);
      }
    }
  }
  if(limits){
    if(lock!=='y'){
      consider(x,'left',limits.left,0,box.top,box.bottom);
      consider(x,'right',limits.right,0,box.top,box.bottom);
    }
    if(lock!=='x'){
      consider(y,'top',limits.top,0,box.left,box.right);
      consider(y,'bottom',limits.bottom,0,box.left,box.right);
    }
  }
  return {x:x.best,y:y.best};
}

// A resize can only move the active edge. An aspect-locked corner has one
// degree of freedom, so choose the nearer reachable guide on either axis.
export function snapBoardResize(box,targets,scale,limits,edges,minWidth,minHeight,maxHeight,aspect) {
  const width=box.right-box.left,height=box.bottom-box.top;
  const signX=edges.x==='right'?1:-1,signY=edges.y==='bottom'?1:-1;
  let lowX=minWidth-width,lowY=minHeight-height;
  let highX=signX>0?limits.right-box.right:box.left-limits.left;
  let highY=Math.min(maxHeight-height,signY>0?limits.bottom-box.bottom:box.top-limits.top);
  if(aspect){
    lowX=Math.max(lowX,lowY*aspect);highX=Math.min(highX,highY*aspect);
    lowY=lowX/aspect;highY=highX/aspect;
  }
  const interval=(sign,low,high)=>sign>0?{min:low,max:high}:{min:-high,max:-low};
  const travel={[edges.x]:interval(signX,lowX,highX),[edges.y]:interval(signY,lowY,highY)};
  const match=snapBoardBox(box,targets,scale,null,limits,edges,travel);
  let dx=match.x?.delta||0,dy=match.y?.delta||0;
  if(aspect && (match.x||match.y) && Math.abs(signX*dx-signY*dy*aspect)>1e-6){
    if(match.x && (!match.y || Math.abs(dx)/aspect<=Math.abs(dy))){
      dy=signY*signX*dx/aspect;match.y=null;
    }else{dx=signX*signY*dy*aspect;match.x=null;}
  }
  const result={...box};
  if(edges.x)result[edges.x]+=dx;
  if(edges.y)result[edges.y]+=dy;
  return {box:result,...match};
}
