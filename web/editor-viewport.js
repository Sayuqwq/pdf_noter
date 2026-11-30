import {captureBodyScroll} from './body-scroll-position.js';

// The reading viewport and the editing chrome have separate dimensions. All
// measurements here are in the card's untransformed layout coordinates.
export function readingBodyViewport(scroll) {
  if (!scroll) return null;
  const box=getComputedStyle(scroll), body=getComputedStyle(scroll.querySelector('.card-body'));
  // Blink reports different used widths for scroll containers with overlay and
  // classic scrollbars. Measure the rendered card in its own layout coordinates.
  const content=scroll.querySelector('.card-body'), bounds=content.getBoundingClientRect();
  const scale=bounds.width/parseFloat(body.width);
  const rect=scroll.getBoundingClientRect();
  const typography=Object.fromEntries(['fontFamily','fontSize','fontStyle','fontWeight','fontStretch',
    'letterSpacing','wordSpacing','fontKerning','fontFeatureSettings','lineBreak','wordBreak','whiteSpace',
    'textIndent','tabSize','overflowWrap','padding'].map(key=>[key,body[key]]));
  typography.lineHeight=String(parseFloat(body.lineHeight)/parseFloat(body.fontSize));
  return {width:scale>0?rect.width/scale:parseFloat(box.width),height:scale>0?rect.height/scale:parseFloat(box.height),
    position:captureBodyScroll(scroll),typography};
}

export function attachEditorViewport(host, editor, initial, onResize) {
  host.style.removeProperty('--editor-body-width');
  const frame=document.createElement('div');
  frame.className='editor-body-viewport';
  editor.before(frame);
  frame.append(editor);
  function size(width,height) {
    frame.style.width=width+'px';
    frame.style.height=height+'px';
    host.style.setProperty('--editor-body-width',width+'px');
    frame.classList.add('sized');
  }
  if(initial) {
    Object.assign(editor.style,initial.typography);
    editor.style.setProperty('--leafnote-font-size',initial.typography.fontSize);
    size(initial.width,initial.height);
  }

  let natural=0, baseline=0, pending=0, dragging=false;
  const automatic=Boolean(initial);
  function contentHeight(){
    // Range rectangles follow real wrapped lines, without changing the focused
    // editable's height, selection, scroll position or reserved scrollbar gutter.
    if(editor.scrollHeight>editor.clientHeight+1)return editor.scrollHeight;
    const range=document.createRange();range.selectNodeContents(editor);
    const box=editor.getBoundingClientRect(), scale=box.width/editor.offsetWidth;
    if(!(scale>0))return null;
    const css=getComputedStyle(editor);
    let bottom=box.top;
    for(const rect of range.getClientRects())bottom=Math.max(bottom,rect.bottom);
    return Math.max(parseFloat(css.lineHeight)||16,(bottom-box.top)/scale+editor.scrollTop)+parseFloat(css.paddingBottom||0);
  }
  function reset(){
    if(!automatic)return;
    natural=contentHeight();baseline=parseFloat(frame.style.height);
  }
  function adjust(){
    pending=0;
    if(!automatic||dragging||!frame.isConnected)return;
    const next=contentHeight();if(next===null||natural===null)return;
    const scale=frame.getBoundingClientRect().width/frame.offsetWidth;
    const available=(document.querySelector('#canvas-viewport')?.getBoundingClientRect().height||innerHeight)/scale
      -(host.offsetHeight-frame.offsetHeight)-12;
    const desired=Math.min(Math.max(baseline,available),Math.max(16,baseline+next-natural));
    if(Math.abs(parseFloat(frame.style.height)-desired)>.5){frame.style.height=desired+'px';onResize();}
  }
  const observer=new MutationObserver(()=>{if(!pending)pending=requestAnimationFrame(adjust);});
  if(automatic){reset();observer.observe(editor,{childList:true,subtree:true,characterData:true});}
  for(const [edge,label] of [['e','宽度'],['s','高度'],['se','大小']]) {
    const grip=document.createElement('span');
    grip.className='editor-body-grip resize-'+edge;
    grip.title='临时调整编辑区'+label;
    frame.append(grip);
    grip.addEventListener('pointerdown',event=>{
      if(event.button!==0)return;
      event.preventDefault();event.stopPropagation();
      const id=event.pointerId, box=frame.getBoundingClientRect(), style=getComputedStyle(frame);
      const width=parseFloat(style.width), height=parseFloat(style.height);
      const x=event.clientX,y=event.clientY,scale=box.width/width;
      dragging=true;
      const original={width:frame.style.width,height:frame.style.height,custom:host.style.getPropertyValue('--editor-body-width')};
      const move=e=>{
        if(e.pointerId!==id)return;
        size(edge.includes('e')?Math.max(32,width+(e.clientX-x)/scale):width,
          edge.includes('s')?Math.max(16,height+(e.clientY-y)/scale):height);
        onResize();
      };
      const end=e=>{
        if(e.pointerId!==id)return;
        grip.removeEventListener('pointermove',move);
        for(const type of ['pointerup','pointercancel','lostpointercapture'])grip.removeEventListener(type,end);
        dragging=false;
        if(grip.hasPointerCapture(id))grip.releasePointerCapture(id);
        if(e.type!=='pointerup'){
          Object.assign(frame.style,{width:original.width,height:original.height});
          host.style.setProperty('--editor-body-width',original.custom);
          frame.classList.toggle('sized',!!original.width);onResize();
        }
        reset();
      };
      grip.setPointerCapture(id);grip.addEventListener('pointermove',move);
      for(const type of ['pointerup','pointercancel','lostpointercapture'])grip.addEventListener(type,end);
    });
  }
  return {reset,destroy(){observer.disconnect();cancelAnimationFrame(pending);}};
}
