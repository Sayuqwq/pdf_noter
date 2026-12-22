import {readingBounds} from './view-rotation.js';
import {scopeSlices, scopeContours, roundedScopePath} from './ai-scope-geometry.js';
import {currentAiMembers} from './ai-versions.js';
import {createAiVersionDialog} from './ai-version-dialog.js';
export {measureAiCardPlacements} from './ai-card-layout.js';

export function createAiUI({workspace,reader,getSession,onUndo,onRedo}) {
  const svgNS='http://www.w3.org/2000/svg';
  const overlay=document.createElementNS(svgNS,'svg');
  overlay.id='ai-scope-outlines';
  overlay.setAttribute('aria-hidden','true');
  workspace.notesLayer.append(overlay);
  const undo=document.querySelector('#ai-undo'), redo=document.querySelector('#ai-redo');
  const abort=new AbortController();
  const refreshVersions=createAiVersionDialog(getSession);
  undo.addEventListener('click',()=>onUndo?.(),{signal:abort.signal});
  redo.addEventListener('click',()=>onRedo?.(),{signal:abort.signal});
  let scopes=[], hidden=new Set(), painted=[], frame=0, identity=null;
  let memberHistory;
  function refreshMembers(history){
    if(memberHistory===history)return;
    memberHistory=history;
    const members=currentAiMembers(history);
    reader.currentAiMembers=members;
    for(const node of workspace.sheet.querySelectorAll('.ai-current,.ai-note,.ai-mark.ai-source-only')){
      node.classList.toggle('ai-current',members.has(node.dataset.id||node.dataset.noteId));
    }
  }
  let scopeKey='',layoutKey='',firstBox=null,band=null,geometry=null;

  // A dashed path spanning a long book makes Chromium rasterize thousands of
  // offscreen dashes on each transform. Keep complete slices for hit testing,
  // but paint only the real contour edges near the scrollport.
  function paintBand() {
    const port=workspace.viewport, z=workspace.canvasScale;
    if(!geometry||workspace.cameraActive||reader.interactiveZoom)return;
    const top=port.scrollTop/z, height=port.clientHeight/z, width=port.clientWidth/z;
    const left=(port.scrollLeft-(parseFloat(workspace.sheet.style.left)||0))/z;
    if(!width||!height || band && top>=band.top && top+height<=band.bottom && left>=band.left && left+width<=band.right)return;
    band={left:left-width*.5,right:left+width*1.5,top:top-height,bottom:top+2*height};
    Object.assign(overlay.style,{left:band.left+'px',top:band.top+'px',width:2*width+'px',height:3*height+'px'});
    overlay.setAttribute('viewBox',[band.left,band.top,2*width,3*height].join(' '));
    for(const {contours,path} of painted){
      if(!path.hasAttribute('display'))path.setAttribute('d',roundedScopePath(contours,8/z,band));
    }
  }
  workspace.viewport.addEventListener('scroll',paintBand,{signal:abort.signal,passive:true});

  function render() {
    frame=0;
    if(identity!==getSession() || !reader.document || !scopes.length) {
      overlay.replaceChildren();painted=[];layoutKey='';firstBox=null;band=null;geometry=null;return;
    }
    const sheet=readingBounds(workspace.sheet),stage=readingBounds(reader.stage);
    const unit=workspace.ratio()*workspace.canvasScale;
    // The extent clips overflow and is also the scroll limit. At fit-width
    // leave half a stroke inside each accessible edge; at overview zoom the
    // surrounding whitespace remains available for the full horizontal outset.
    const extent=readingBounds(workspace.extent),inset=1.2/workspace.canvasScale;
    geometry={spread:reader.readingMode==='double',sheetWidth:sheet.width/unit,
      stageLeft:(stage.left-sheet.left)/unit,stageTop:(stage.top-sheet.top)/unit,canvasScale:workspace.canvasScale,
      minX:(extent.left-sheet.left)/unit+inset,maxX:(extent.right-sheet.left)/unit-inset};
    const key=JSON.stringify(geometry);
    if(layoutKey===key && firstBox===reader.pages[0]?.layoutBox){paintBand();return;}
    layoutKey=key;firstBox=reader.pages[0]?.layoutBox;
    const fragment=document.createDocumentFragment(), next=[],shapes=new Map(),drawn=new Map();
    for(const entry of scopes) {
      const completed=entry.state==='completed';
      if(completed && hidden.has(entry.id))continue;
      const logical=entry.scope||entry;
      const span=[logical.start?.pageIndex,logical.start?.y,logical.end?.pageIndex,logical.end?.y].join(',');
      if(!shapes.has(span)){
        const slices=scopeSlices(logical,reader.pages,geometry);
        shapes.set(span,{slices,contours:scopeContours(slices)});
      }
      const shape=shapes.get(span);if(!shape.slices.length)continue;
      const path=document.createElementNS(svgNS,'path');
      path.dataset.scopeId=entry.id;
      path.dataset.state=completed?'completed':'editing';
      path.setAttribute('stroke-width',String(2/workspace.canvasScale));
      path.setAttribute('stroke-dasharray',`${7/workspace.canvasScale} ${5/workspace.canvasScale}`);
      const key=path.dataset.state+span;
      drawn.get(key)?.setAttribute('display','none');drawn.set(key,path);
      fragment.append(path);
      next.push({entry,...shape,path});
    }
    overlay.replaceChildren(fragment);painted=next;band=null;paintBand();
  }

  function schedule(){
    if(!frame && (scopes.length||overlay.childElementCount))frame=requestAnimationFrame(render);
  }
  function refresh({scopes:current=[],hiddenIds=[],canUndo=false,canRedo=false}={}) {
    undo.disabled=!canUndo;redo.disabled=!canRedo;
    refreshVersions();
    const session=getSession(), excluded=new Set(hiddenIds);
    refreshMembers(session?.aiHistory);
    const key=JSON.stringify(current.map(e=>{
      const s=e.scope||e;
      return [e.id,e.state,s.start?.pageIndex,s.start?.y,s.end?.pageIndex,s.end?.y,excluded.has(e.id)];
    }));
    if(identity!==session || scopeKey!==key){
      layoutKey='';scopeKey=key;identity=session;scopes=current;hidden=excluded;schedule();
    }
  }
  // Hit-testing is explicit: the SVG is transparent to selection, wheel, pen
  // and pan gestures. Right-clicks inside overlapping scopes use the newest.
  function scopeAt(clientX,clientY){
    if(!identity || identity!==getSession())return null;
    if(frame){cancelAnimationFrame(frame);render();}
    const box=readingBounds(workspace.sheet),unit=workspace.ratio()*workspace.canvasScale;
    const x=(clientX-box.left)/unit,y=(clientY-box.top)/unit;
    for(let i=painted.length-1;i>=0;i--){
      const {entry,slices}=painted[i];
      if(entry.state==='completed' && slices.some(r=>x>=r.left&&x<=r.right&&y>=r.top&&y<r.bottom))return entry;
    }
    return null;
  }
  return {refresh,schedule,scopeAt,destroy(){
    abort.abort();cancelAnimationFrame(frame);overlay.remove();painted=[];scopes=[];
  }};
}
