import {minimapDefaults,minWidthRatio,maxWidthRatio,panelWidth,panelWidthRatio,clamp} from './minimap-layout.js';
import {createMinimapView} from './minimap-view.js';

export function createMinimap({reader,workspace,history,navigate,changeLayout,save,blocked}) {
  const $=s=>document.querySelector(s), area=$('#document-area'), panel=$('#minimap-panel'), outline=$('#outline-panel');
  const toggle=$('#minimap-toggle'), options=$('#minimap-options-panel'), handle=$('#minimap-resizer');
  const track=panel.querySelector('.minimap-track'), guide=$('#minimap-guide'), viewport=workspace.viewport;
  let dockedViewportWidth=0;
  const view=createMinimapView(panel,reader,workspace,()=>dockedViewportWidth);
  let active=false, config={...minimapDefaults}, slide=null, sizing=null, gutters=null;

  function dimensions() {
    const outlineWidth=area.classList.contains('outline-pinned')?outline.offsetWidth:0;
    const canvasToPanel=workspace.ratio()/workspace.uiScale;
    const vertical=(gutters?.width??viewport.offsetWidth-viewport.clientWidth)*canvasToPanel;
    const horizontal=(gutters?.height??viewport.offsetHeight-viewport.clientHeight)*canvasToPanel;
    // Rotating the native scrollport also rotates its two scrollbar gutters.
    const q=workspace.rotation, right=[vertical,0,0,horizontal][q],left=[0,horizontal,vertical,0][q];
    return {available:Math.max(0,area.clientWidth-outlineWidth-left-right),
      outlineWidth:outlineWidth+left,gutter:right,bottom:[horizontal,vertical,0,0][q],top:[0,0,horizontal,vertical][q]};
  }
  function layout() {
    if(panel.hidden)return;
    const {outlineWidth,gutter,bottom,top}=dimensions();
    const width=panelWidth(workspace.layoutReference.minimapPageWidth*2,config.widthRatio);
    dockedViewportWidth=workspace.baseWidth;
    panel.style.width=width+'px';
    area.style.setProperty('--floating-map-width',width+'px');
    workspace.setFloatingMap(config.side,config.pinned?0:width);
    panel.style.setProperty('--map-gutter',gutter+'px');
    panel.style.setProperty('--map-outline',outlineWidth+'px');
    panel.style.setProperty('--map-bottom',bottom+'px');
    panel.style.setProperty('--map-top',top+'px');
    handle.setAttribute('aria-valuemin',(minWidthRatio*100).toFixed(2));
    handle.setAttribute('aria-valuemax',(maxWidthRatio*100).toFixed(2));
    handle.setAttribute('aria-valuenow',(config.widthRatio*100).toFixed(2));
    view.schedule();
  }
  function sync() {
    panel.hidden=!active||!config.visible;
    area.classList.toggle('minimap-docked',!panel.hidden&&config.pinned);
    panel.dataset.side=config.side;panel.toggleAttribute('data-pinned',config.pinned);
    toggle.setAttribute('aria-pressed',String(active&&config.visible));
    for(const radio of options.querySelectorAll('input'))radio.checked=radio.value===(radio.name==='minimap-side'?config.side:config.pinned?'pinned':'floating');
    if(panel.hidden){workspace.setFloatingMap(config.side,0);view.reset();}else layout();
  }
  function change(values) {
    if(!active||blocked()||Object.entries(values).every(([k,v])=>config[k]===v))return;
    const next={...config,...values};
    const resizes=(config.visible&&config.pinned)||(next.visible&&next.pinned);
    const apply=()=>{config=next;sync();};
    if(resizes)changeLayout(apply);else apply();
    save({...config});
  }
  toggle.addEventListener('click',()=>change({visible:!config.visible}));
  options.addEventListener('change',event=>{
    const radio=event.target;
    change(radio.name==='minimap-side'?{side:radio.value}:{pinned:radio.value==='pinned'});
  });

  function scrollEnd() {
    if(!slide)return;
    const id=slide.id;slide=null;delete track.dataset.drag;
    if(track.hasPointerCapture(id))track.releasePointerCapture(id);
    history.record();view.schedule();
  }
  track.addEventListener('pointerdown',event=>{
    if(event.button!==0||blocked())return;
    const g=view.geometry();
    if(!g||!g.range)return;
    const rect=track.getBoundingClientRect(),ui=workspace.uiScale,y=(event.clientY-rect.top)/ui;
    const onThumb=g.thumbRange>=1&&g.travel>0&&y>=g.slider&&y<=g.slider+g.height;
    if(!onThumb && y>=g.paperExtent)return;
    event.preventDefault();track.focus({preventScroll:true});
    if(!onThumb){navigate(view.centerTarget(g,y));return;}
    history.record();view.suspend();
    slide={id:event.pointerId,x:event.clientX,y:event.clientY,rect,ui,g,start:viewport.scrollTop};
    track.dataset.drag='';track.setPointerCapture(event.pointerId);view.schedule();
  });
  track.addEventListener('pointermove',event=>{
    if(!slide||slide.id!==event.pointerId)return;
    const {x,y,rect,g,start,ui}=slide;
    const away=Math.min(Math.abs(event.clientX-x),Math.abs(event.clientX-rect.left),Math.abs(event.clientX-rect.right));
    const reset=navigator.platform.startsWith('Win')&&away>140*ui;
    viewport.scrollTop=reset?start:clamp(Math.min(start,g.thumbRange)+(event.clientY-y)/ui*g.thumbRange/g.travel,0,g.thumbRange);
  });
  for(const name of ['pointerup','pointercancel','lostpointercapture'])track.addEventListener(name,event=>{if(event.pointerId===slide?.id)scrollEnd();});
  track.addEventListener('wheel',event=>{
    if(event.ctrlKey||event.metaKey||blocked())return;
    event.preventDefault();history.interaction('wheel');
    const unit=event.deltaMode===1?16:event.deltaMode===2?viewport.clientHeight*workspace.ratio():1;
    if(event.shiftKey)viewport.scrollLeft+=(event.deltaX||event.deltaY)*unit/workspace.ratio();
    else viewport.scrollBy({left:event.deltaX*unit/workspace.ratio(),top:event.deltaY*unit/workspace.ratio(),behavior:'instant'});
  },{passive:false});
  track.addEventListener('keydown',event=>{
    if(blocked()||event.altKey||event.ctrlKey||event.metaKey)return;
    const top=viewport.scrollTop,h=viewport.clientHeight;
    const next={Home:0,End:viewport.scrollHeight,PageUp:top-h,PageDown:top+h,ArrowUp:top-40,ArrowDown:top+40}[event.key];
    if(next===undefined)return;
    event.preventDefault();event.stopPropagation();history.record();viewport.scrollTop=next;history.record();
  });

  function moveGuide(event) {
    if(!sizing||event.pointerId!==sizing.id)return;
    const d=sizing,sign=config.side==='left'?1:-1;
    const pixels=clamp(d.start+sign*(event.clientX-d.x)/d.ui,d.min,d.max);
    d.ratio=panelWidthRatio(d.available,pixels);
    if(Math.abs(event.clientX-d.x)>1)d.moved=true;
    guide.style.left=(d.edge+sign*(pixels-d.start))+'px';guide.hidden=!d.moved;
  }
  function endSize(commit) {
    if(!sizing)return;
    const d=sizing;sizing=null;guide.hidden=true;
    if(handle.hasPointerCapture(d.id))handle.releasePointerCapture(d.id);
    if(commit&&d.moved)change({widthRatio:d.ratio});
  }
  handle.addEventListener('pointerdown',event=>{
    if(event.button!==0||blocked())return;
    const available=workspace.layoutReference.minimapPageWidth*2,rect=panel.getBoundingClientRect(),ui=workspace.uiScale;
    const width=r=>panelWidth(available,r);
    if(available<=0)return;
    const edge=((config.side==='left'?rect.right:rect.left)-area.getBoundingClientRect().left)/ui;
    sizing={id:event.pointerId,x:event.clientX,ui,edge,start:width(config.widthRatio),min:width(minWidthRatio),max:width(maxWidthRatio),available,ratio:config.widthRatio};
    event.preventDefault();handle.focus({preventScroll:true});handle.setPointerCapture(event.pointerId);
  });
  handle.addEventListener('pointermove',moveGuide);
  handle.addEventListener('pointerup',event=>{if(event.pointerId===sizing?.id){moveGuide(event);endSize(true);}});
  for(const name of ['pointercancel','lostpointercapture'])handle.addEventListener(name,event=>{if(event.pointerId===sizing?.id)endSize(false);});
  handle.addEventListener('dblclick',event=>{event.preventDefault();change({widthRatio:minimapDefaults.widthRatio});});
  handle.addEventListener('keydown',event=>{
    const sign=config.side==='left'?1:-1, step=1/48;
    const next={ArrowLeft:config.widthRatio-sign*step,ArrowRight:config.widthRatio+sign*step,Home:minWidthRatio,End:maxWidthRatio,Enter:minimapDefaults.widthRatio}[event.key];
    if(next===undefined)return;
    event.preventDefault();event.stopPropagation();change({widthRatio:clamp(next,minWidthRatio,maxWidthRatio)});
  });
  const cancel=()=>{endSize(false);scrollEnd();};
  window.addEventListener('blur',cancel);window.addEventListener('resize',cancel);
  window.addEventListener('keydown',event=>{
    if(sizing&&event.key==='Escape'){event.preventDefault();event.stopImmediatePropagation();endSize(false);}
  },true);
  const observer=new ResizeObserver(entries=>{
    const entry=entries.find(item=>item.target===viewport);
    if(entry){
      // Separately rounded DOM widths can make a docked panel oscillate between two widths.
      const border=entry.borderBoxSize[0],content=entry.contentBoxSize[0];
      gutters={width:Math.max(0,border.inlineSize-content.inlineSize),height:Math.max(0,border.blockSize-content.blockSize)};
    }
    layout();
  });
  observer.observe(area);observer.observe(outline);observer.observe(viewport);
  return {layout,view,cancel,
    activate(prefs){cancel();view.reset();config={...minimapDefaults,...prefs};active=true;sync();},
    deactivate(){cancel();active=false;options.hidePopover();sync();}};
}
