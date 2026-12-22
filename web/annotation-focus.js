import {readingBounds,screenRect,toScreen} from './view-rotation.js';
import {canRelinkMark} from './annotation-links.js';
import {createSelectionToolbar} from './selection-toolbar.js';
import {scopeContours,roundedScopePath} from './ai-scope-geometry.js';

function highlightFrame(corners,unit) {
  const xs=corners.map(p=>p[0]),ys=corners.map(p=>p[1]);
  const left=Math.min(...xs),top=Math.min(...ys);
  const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
  svg.style.left=left+'px';svg.style.top=top+'px';
  svg.setAttribute('width',Math.max(...xs)-left);svg.setAttribute('height',Math.max(...ys)-top);
  svg.setAttribute('aria-hidden','true');
  const local=corners.map(([x,y])=>[x-left,y-top]);
  const shape=roundedScopePath([local],4*unit);
  for(const name of ['focus-halo','focus-edge']){
    const path=document.createElementNS(svg.namespaceURI,'path');
    path.setAttribute('class',name);path.setAttribute('d',shape);svg.append(path);
  }
  return svg;
}

/** LeafNote-style source outlines on the shared sheet; pointer-transparent. */
export function createAnnotationFocus({workspace,getNote,getRects,highlightClickPoint=()=>null,isDirect=()=>false,hidePopup=()=>false,isEditing=()=>false,isTextSelection=()=>false,canLocate=()=>false,onLocate,onEdit,onAppearance,onCopy,onDelete,onDetach,onRelink}) {
  const layer=document.createElement('div');layer.className='annotation-focus-layer';
  const frames=document.createElement('div');layer.append(frames);
  let frameKey=null;
  workspace.notesLayer.append(layer);
  const popover=document.createElement('div');popover.id='annotation-popover';document.body.append(popover);
  const toolbar=createSelectionToolbar(popover,{commentId:'edit-selected-annotation',copyId:'copy-selected-annotation',commentLabel:'编辑选中的批注',
    onCreate:(appearance,edit)=>{const note=getNote();if(!note)return;if(edit){toolbar.hide();onEdit(note.id);}else onAppearance(note,appearance);},
    onStyle:appearance=>{const note=getNote();if(note?.type==='highlight')onAppearance(note,appearance);},
    onLocate:()=>{const note=getNote();if(note&&canLocate(note))onLocate(note);},
    onDelete:()=>{const note=getNote();if(canRelinkMark(note))onDelete(note.id);},
    onDetach:()=>{const note=getNote();if(canRelinkMark(note)&&canLocate(note))onDetach(note.id);},
    onRelink:()=>{const note=getNote();if(canRelinkMark(note))onRelink?.(note.id);},
    onCopy:()=>{const note=getNote();if(note?.type==='highlight')onCopy(note);}});
  function render() {
    const note=getNote(),rects=note?getRects(note):[];
    frames.classList.toggle('direct-target',!!note&&isDirect());
    if(!note||!rects.length){if(frameKey!==null)frames.replaceChildren();frameKey=null;toolbar.hide();return;}
    const sheet=readingBounds(workspace.sheet),view=readingBounds(workspace.viewport);
    const scale=workspace.ratio()*workspace.canvasScale,unit=1/workspace.canvasScale,pad=2*workspace.ratio();
    layer.style.setProperty('--focus-unit',unit);
    const round=value=>Math.round(value*1000)/1000;
    const boxes=rects.map(r=>({left:round((r.left-sheet.left-pad)/scale),right:round((r.right-sheet.left+pad)/scale),
      top:round((r.top-sheet.top-pad)/scale),bottom:round((r.bottom-sheet.top+pad)/scale)}));
    // Panning moves the sheet and its marks together. Only retrace a boundary
    // when its sheet coordinates or the zoom-dependent corner radius change.
    const key=JSON.stringify([note.id,note.type,unit,boxes]);
    if(key!==frameKey){
      const shapes=note.type==='highlight'?scopeContours(boxes).map(loop=>highlightFrame(loop,unit)):boxes.map(box=>{
        const frame=document.createElement('div');
        Object.assign(frame.style,{left:box.left+'px',top:box.top+'px',width:(box.right-box.left)+'px',height:(box.bottom-box.top)+'px'});
        return frame;
      });
      for(const frame of shapes){frame.classList.add('annotation-source-focus');frame.dataset.noteId=note.id;}
      frames.replaceChildren(...shapes);frameKey=key;
    }
    const visible=rects.filter(r=>r.right>view.left&&r.left<view.right&&r.bottom>view.top&&r.top<view.bottom).at(-1);
    if(!visible||!isDirect()||hidePopup()||isEditing()||isTextSelection()){toolbar.hide();return;}
    popover.dataset.noteId=note.id;
    const anchor=screenRect(visible),click=highlightClickPoint(note.id);
    toolbar.show({color:note.color,style:note.style,locateEnabled:canLocate(note),linkTarget:!!note.positionLinkId,deleteVisible:canRelinkMark(note),textActions:note.type==='highlight',detachEnabled:canLocate(note),rect:{left:anchor.left,top:anchor.bottom+8*workspace.ratio(),avoid:click&&toScreen(click.x,click.y)}});
  }
  return {render,hideToolbar:toolbar.hide,setColors:toolbar.setColors};
}
