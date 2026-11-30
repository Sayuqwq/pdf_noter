import {canRelinkMark} from './annotation-links.js';
import {createSelectionToolbar} from './selection-toolbar.js';

/** LeafNote-style source outlines on the shared sheet; pointer-transparent. */
export function createAnnotationFocus({workspace,getNote,getRects,highlightClickPoint=()=>null,isDirect=()=>false,isEditing=()=>false,isTextSelection=()=>false,canLocate=()=>false,onLocate,onEdit,onAppearance,onCopy,onDelete,onDetach,onRelink}) {
  const layer=document.createElement('div');layer.className='annotation-focus-layer';
  const frames=document.createElement('div');layer.append(frames);
  workspace.sheet.append(layer);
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
    if(!note||!rects.length){frames.replaceChildren();toolbar.hide();return;}
    const sheet=workspace.sheet.getBoundingClientRect(),view=workspace.viewport.getBoundingClientRect();
    const scale=workspace.ratio()*workspace.canvasScale,unit=1/workspace.canvasScale,pad=2*workspace.ratio();
    layer.style.setProperty('--focus-unit',unit);
    while(frames.children.length>rects.length)frames.lastChild.remove();
    rects.forEach((rect,index)=>{
      let frame=frames.children[index];if(!frame){frame=document.createElement('div');frame.className='annotation-source-focus';frames.append(frame);}
      frame.dataset.noteId=note.id;
      Object.assign(frame.style,{left:`${(rect.left-sheet.left-pad)/scale}px`,top:`${(rect.top-sheet.top-pad)/scale}px`,width:`${(rect.width+pad*2)/scale}px`,height:`${(rect.height+pad*2)/scale}px`});
    });
    const visible=rects.filter(r=>r.right>view.left&&r.left<view.right&&r.bottom>view.top&&r.top<view.bottom).at(-1);
    if(!visible||isEditing()||isTextSelection()){toolbar.hide();return;}
    popover.dataset.noteId=note.id;
    toolbar.show({color:note.color,style:note.style,locateEnabled:canLocate(note),linkTarget:!!note.positionLinkId,deleteVisible:canRelinkMark(note),textActions:note.type==='highlight',detachEnabled:canLocate(note),rect:{left:visible.left,top:visible.bottom+8*workspace.ratio(),avoid:highlightClickPoint(note.id)}});
  }
  return {render,hideToolbar:toolbar.hide,setColors:toolbar.setColors};
}
