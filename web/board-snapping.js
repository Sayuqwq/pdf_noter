import {readingBounds,readingPointer} from './view-rotation.js';
import {axisGesture} from './object-movement.js';
import {BOARD_SIDE_MARGIN,boardDragDelta,boardDragPoint,boardEnvelope,boardTransform} from './board-geometry.js';
import {snapBoardBox,snapBoardResize,SNAP_REACH} from './board-alignment.js';
import {ConnectorWindow} from './connector-window.js';

const controls='.note-card,.position-link,.image-object';
// A complete pair of taps toggles once. An auto-repeating or interrupted
// keystroke cannot become the first half of a later shortcut.
export function installAlignmentShortcut(toggle, available){
  let first=null, down=null;
  const reset=()=>{first=down=null;};
  const accept=e=>e.key?.toLowerCase()==='a'&&!e.repeat&&!e.ctrlKey&&!e.metaKey&&!e.altKey&&!e.shiftKey&&
    !e.defaultPrevented&&!e.isComposing&&e.keyCode!==229&&
    !e.composedPath().some(node=>node.isContentEditable||node.matches?.('input,textarea,select,dialog'))&&available();
  window.addEventListener('keydown',e=>{
    if(!accept(e)){reset();return;}
    if(down===null)down=performance.now();
  },true);
  window.addEventListener('keyup',e=>{
    const now=performance.now();
    if(!accept(e)||down===null||now-down>400){reset();return;}
    down=null;
    if(first!==null&&now-first<=400){reset();toggle();}
    else first=now;
  },true);
  for(const event of ['pointerdown','compositionstart','blur'])window.addEventListener(event,reset,true);
}
function sheetBox(r,v){
  return {left:(r.left-v.left)/v.scale,right:(r.right-v.left)/v.scale,
    top:(r.top-v.top)/v.scale,bottom:(r.bottom-v.top)/v.scale};
}

export function createSnapDrag(workspace,reader,getNotes){
  let enabled=false,refresh=null;
  const guides=document.createElement('div'),crossX=document.createElement('i'),crossY=document.createElement('i');
  guides.className='board-snap-guides';guides.setAttribute('aria-hidden','true');guides.hidden=true;
  guides.append(crossX,crossY);workspace.notesLayer.append(guides);
  function setEnabled(value){
    if(enabled===value)return;
    enabled=value;
    if(!value)guides.hidden=true;
    refresh?.();
  }
  function draw({x,y},s){
    guides.hidden=!x&&!y;crossX.hidden=!x;crossY.hidden=!y;
    if(x)Object.assign(crossX.style,{left:x.line+'px',top:x.start+'px',width:1/s+'px',height:x.end-x.start+'px'});
    if(y)Object.assign(crossY.style,{left:y.start+'px',top:y.line+'px',width:y.end-y.start+'px',height:1/s+'px'});
  }
  const notesLane=page=>reader.readingMode==='double'&&reader.pages[page]?.side===0?'left':'right';
  function targetIndex(nodes,kind){
    const caches=new Map(),excluded=new Set(nodes),first=nodes[0];
    // Index stationary bounds in sheet coordinates once per surface, only on
    // the first magnetic move. Scroll/zoom reuse the index and raw grab point.
    return function collect(scope,now){
      if(caches.has(scope))return caches.get(scope);
      const records=new Map(getNotes().map(n=>[n.id,n]));
      const index=new ConnectorWindow();
      function add(rect){
        if(rect.right>rect.left&&rect.bottom>rect.top)index.set(rect,{box:rect,sources:[]});
      }
      for(const n of workspace.sheet.querySelectorAll(controls)){
        if(n.hidden||excluded.has(n))continue;
        const note=records.get(n.dataset.noteId||n.dataset.id);if(!note)continue;
        const card=n.matches('.note-card'),onPdf=n.matches('.image-object')&&note.surface!=='notes';
        const plane=onPdf?note.pageIndex:notesLane(card?note.cardPageIndex??note.pageIndex:note.pageIndex);
        if(plane===scope)add(sheetBox(readingBounds(n),now));
      }
      if(typeof scope==='number'){
        const page=sheetBox(reader.getPageClientRect(scope),now),w=page.right-page.left,h=page.bottom-page.top;
        for(const note of records.values()){
          if(note.pageIndex!==scope||note.type!=='region'||!note.rects?.length||kind==='region'&&note.id===first.dataset.id)continue;
          add(boardEnvelope(note.rects.map(([x,y,width,height])=>({left:page.left+x*w,right:page.left+(x+width)*w,
            top:page.top+y*h,bottom:page.top+(y+height)*h}))));
        }
      }
      caches.set(scope,index);return index;
    };
  }
  function dragAxis(start,onChange,nodes,kind='board',initialBox,initialLimits){
    const before=boardTransform(workspace),first=nodes[0];
    const moving=sheetBox(initialBox||boardEnvelope(nodes.map(n=>readingBounds(n))),before);
    const fixed=initialLimits&&sheetBox(initialLimits,before);
    const bounded=nodes.some(n=>n.matches('.position-link,.note-card'));
    const collect=targetIndex(nodes,kind);
    let home,lastLane;
    function project(point){
      if(!enabled)return point;
      const now=boardTransform(workspace),delta=boardDragDelta(start,point,before,now);
      if(Math.hypot(delta.x,delta.y)*now.scale<3){guides.hidden=true;return point;}
      if(home==null){
        const note=getNotes().find(n=>n.id===(first.dataset.noteId||first.dataset.id));
        if(!note)return point;
        home=first.matches('.note-card')?note.cardPageIndex??note.pageIndex:note.pageIndex;
      }
      let page=home,scope=kind==='region'?home:notesLane(home);
      if(kind==='image'||kind==='link'){
        const raw=boardDragPoint(start,point,before,now),hit=reader.notesHit(readingPointer(raw).clientX,readingPointer(raw).clientY);
        if(hit)lastLane=hit.pageIndex;
        if(!hit&&kind==='image'){
          page=reader.pageAtClientPoint(readingPointer(raw).clientX,readingPointer(raw).clientY)?.index;
          if(page==null){guides.hidden=true;return point;}
          scope=page;
        }else{page=lastLane??home;scope=notesLane(page);}
      }
      const box={left:moving.left+delta.x,right:moving.right+delta.x,top:moving.top+delta.y,bottom:moving.bottom+delta.y};
      let limits=fixed;
      if(!limits){
        const rawBounds=typeof scope==='number'?reader.getPageClientRect(page):reader.getNotesClientRect(page);
        if(!rawBounds){guides.hidden=true;return point;}
        limits=sheetBox(rawBounds,now);
        if(typeof scope!=='number'&&bounded){
          limits.left+=BOARD_SIDE_MARGIN;limits.right-=BOARD_SIDE_MARGIN;limits.top+=6;
          limits.bottom-=Math.max(0,80-(box.bottom-box.top));
        }
      }
      const index=collect(scope,now),reach=SNAP_REACH/now.scale;
      const match=snapBoardBox(box,index.collect(box.top-reach,box.bottom+reach),now.scale,point.axis,limits);
      draw(match,now.scale);
      if(!match.x&&!match.y)return point;
      return {...point,unsnapped:point,clientX:readingPointer(point).clientX+(match.x?.delta??0)*now.scale,
        clientY:readingPointer(point).clientY+(match.y?.delta??0)*now.scale};
    }
    const axis=axisGesture(start,p=>onChange(project(p)));
    const redraw=()=>onChange(project(axis.current()));
    refresh=redraw;
    return {point:e=>project(axis.point(e)),close(){
      axis.close();
      if(refresh===redraw){refresh=null;guides.hidden=true;}
    }};
  }
  dragAxis.resize=(node,note,kind,onChange)=>{
    const collect=targetIndex([node],kind);
    const page=kind==='card'?note.cardPageIndex??note.pageIndex:note.pageIndex;
    const scope=kind==='region'||(kind==='image'&&note.surface!=='notes')?page:notesLane(page);
    refresh=onChange;
    return {
      project(raw,options){
        if(!enabled)return raw;
        const now=boardTransform(workspace),s=now.scale,box=sheetBox(raw,now),reach=SNAP_REACH/s;
        const targets=collect(scope,now).collect(box.top-reach,box.bottom+reach);
        const result=snapBoardResize(box,targets,s,sheetBox(options.bounds,now),options.edges,
          options.minWidth/s,options.minHeight/s,options.maxHeight/s,options.aspect);
        draw(result,s);
        const b=result.box;
        return {left:raw.left+(b.left-box.left)*s,right:raw.right+(b.right-box.right)*s,
          top:raw.top+(b.top-box.top)*s,bottom:raw.bottom+(b.bottom-box.bottom)*s,
          width:(b.right-b.left)*s,height:(b.bottom-b.top)*s};
      },
      close(){if(refresh===onChange){refresh=null;guides.hidden=true;}}
    };
  };
  dragAxis.setEnabled=setEnabled;
  return dragAxis;
}
