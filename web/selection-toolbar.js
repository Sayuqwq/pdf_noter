import {LEAF_COLORS, LEAF_STYLES} from './annotation-editor.js';

// Fixed inline SVGs use the application's outline icon style; names remain
// available through native tooltips and accessible labels.
const ACTION_ICONS={
  comment:'<path d="M21 14a3 3 0 0 1-3 3H8l-5 4V6a3 3 0 0 1 3-3h12a3 3 0 0 1 3 3z"/><path d="M7 8h10M7 12h7"/>',
  copy:'<rect x="8" y="8" width="12" height="13" rx="2"/><path d="M15 8V3H3v13h5"/>',
  locate:'<circle cx="12" cy="12" r="7"/><circle cx="12" cy="12" r="2"/><path d="M12 2v3m0 14v3M2 12h3m14 0h3"/>',
  relink:'<path d="m10 14 4-4M8 16l-2 2a4 4 0 0 1-6-6l4-4a4 4 0 0 1 6 0m4 0 2-2a4 4 0 0 1 6 6l-4 4a4 4 0 0 1-6 0" transform="translate(1 1) scale(.9)"/><path d="M14 2h8v8m0-8-5 5"/>',
  remove:'<path d="M3 6h18M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7M14 10v7"/>',
  detach:'<path d="m8 16-2 2a4.2 4.2 0 0 1-6-6l4-4a4.2 4.2 0 0 1 6 0m4 0 2-2a4.2 4.2 0 0 1 6 6l-4 4a4.2 4.2 0 0 1-6 0" transform="translate(1 1) scale(.9)"/><path d="m3 3 18 18"/>'
};
const STYLE_ICONS={
  light:'<path d="m14 3 7 7-9 9-7-7zM5 12l-2 6 3 3 6-2M2 22h10"/>',
  underline:'<path d="M6 3v8a6 6 0 0 0 12 0V3M4 21h16"/>',
  wave:'<path d="M6 3v7a6 6 0 0 0 12 0V3M3 21q2-4 4 0t4 0 4 0 4 0 3 0"/>',
  marker:'<path d="m14 3 7 7-9 9-7-7zM5 12l-2 6 3 3 6-2M2 22h18" stroke-width="3"/>',
  double:'<path d="M6 2v7a6 6 0 0 0 12 0V2M4 19h16M4 23h16"/>',
  dotted:'<path d="M6 3v8a6 6 0 0 0 12 0V3"/><path d="M3.25 21h0 M6.75 21h0 M10.25 21h0 M13.75 21h0 M17.25 21h0 M20.75 21h0" stroke-width="1.9" stroke-linecap="round"/>',
  dashed:'<path d="M6 3v7a6 6 0 0 0 12 0V3"/><path d="M1.5 21h8 M14.5 21h8" stroke-width="2.5" stroke-linecap="butt"/>',
  del:'<path d="M17 5C10-1 3 8 11 10s10 10 1 11c-3 0-5-1-6-3M3 12h18"/>',
  textColor:'<path d="m5 19 7-16 7 16M8 13h8M3 22h18"/>',
  handDrawnCircle:'<path d="M20 5C14-1 1 5 3 14s16 10 19 1S14-1 6 4"/>',
  mosaic:'<path d="M3 3h18v18H3zM9 3v18M15 3v18M3 9h18M3 15h18"/>',
  outline:'<rect x="3" y="4" width="18" height="16" rx="1"/><path d="M7 9h10M7 15h7"/>'
};
function glyph(paths){
  const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
  svg.setAttribute('class','leaf-selection-icon');svg.setAttribute('viewBox','0 0 24 24');
  svg.setAttribute('aria-hidden','true');svg.setAttribute('focusable','false');svg.innerHTML=paths;return svg;
}
function iconAction(button,name){button.replaceChildren(glyph(ACTION_ICONS[name]));button.classList.add('leaf-selection-action');}

/* LeafNote content.js:405–420,492–524: palette/style/comment controls.
 * Only the controls and their semantics are reused. Selection and persistence
 * belong to the PDF host; this module never captures DOM selection or saves data.
 */
export function createSelectionToolbar(container, {onCreate = () => {}, onCopy = () => {}, onStyle = null, onLocate = null, onDelete = null, onDetach = null, onRelink = null, commentId = 'add-selection', copyId = 'copy-selection', commentLabel = '添加批注'} = {}) {
  let color = LEAF_COLORS[0], style = 'light';
  container.replaceChildren(); container.classList.add('leaf-selection-toolbar');
  container.setAttribute('role', 'toolbar'); container.setAttribute('aria-label', '页笺标记工具栏');
  const palette = document.createElement('div'); palette.className = 'leaf-selection-colors';
  function setColors(values) {
    palette.replaceChildren();
    for (const [index,value] of values.entries()) {
    const button = document.createElement('button'); button.type = 'button'; button.className = 'leaf-selection-color';
    button.dataset.color = value; button.style.background = value; button.title = `颜色 ${index + 1} · ${value}`;
    button.setAttribute('aria-label', button.title);
    button.addEventListener('click', () => { color = value; refreshColors(); onCreate({color, style}, false); }); palette.append(button);
    }
    palette.append(samplerButton('取色',()=>{const generation=shownFor;
      return sampleColor(value=>{if(container.hidden||shownFor!==generation)return;color=value;refreshColors();onCreate({color,style},false);});
    }));
    refreshColors();
  }
  let shownFor=0;
  setColors(LEAF_COLORS);
  const styles=document.createElement('div');styles.className='leaf-selection-styles';
  styles.setAttribute('role','group');styles.setAttribute('aria-label','标记样式');
  for(const [value,label] of Object.entries(LEAF_STYLES)){
    const button=document.createElement('button');button.type='button';button.className='leaf-selection-style';
    button.dataset.style=value;button.title=label;button.setAttribute('aria-label',label);
    button.append(glyph(STYLE_ICONS[value]));
    button.addEventListener('click',()=>{if(style===value)return;style=value;refreshStyle();onStyle?.({color,style});});
    styles.append(button);
  }
  function refreshStyle(){for(const button of styles.children)button.setAttribute('aria-pressed',String(button.dataset.style===style));}
  refreshStyle();
  const annotate = document.createElement('button'); annotate.type = 'button'; annotate.id = commentId; annotate.className = 'leaf-selection-comment'; annotate.setAttribute('aria-label', commentLabel);annotate.title=commentLabel;iconAction(annotate,'comment');
  annotate.addEventListener('click', () => onCreate({color, style}, true));
  const copy = document.createElement('button'); copy.type = 'button'; copy.id = copyId; copy.className = 'leaf-selection-copy'; copy.title = '复制选中文字'; copy.setAttribute('aria-label', '复制选中文字');iconAction(copy,'copy');
  copy.addEventListener('click', onCopy);
  const locate = onLocate ? document.createElement('button') : null;
  if (locate) {
    locate.type='button'; locate.className='leaf-selection-locate'; locate.setAttribute('aria-label','定位批注文字');iconAction(locate,'locate');
    locate.addEventListener('click', onLocate);
  }
  const remove = onDelete ? document.createElement('button') : null;
  if(remove){
    remove.type='button';remove.className='leaf-selection-delete';iconAction(remove,'remove');
    remove.title='删除原文标记和批注框（Del）';remove.setAttribute('aria-label','删除批注');
    remove.addEventListener('click',onDelete);
  }
  const detach = onDetach ? document.createElement('button') : null;
  if(detach){
    detach.type='button';detach.className='leaf-selection-detach';iconAction(detach,'detach');
    detach.setAttribute('aria-label','断开链接');detach.addEventListener('click',onDetach);
  }
  const relink=onRelink?document.createElement('button'):null;
  if(relink){
    relink.type='button';relink.className='leaf-selection-relink';iconAction(relink,'relink');
    relink.title='重新链接';relink.setAttribute('aria-label','重新链接');relink.addEventListener('click',onRelink);
  }
  // Keep the PDF range while choosing a style or using the first-row actions.
  container.addEventListener('pointerdown', event => event.preventDefault());
  const primary=document.createElement('div');primary.className='leaf-selection-primary';
  primary.append(palette, annotate, ...(locate ? [locate] : []), ...(relink?[relink]:[]), copy, ...(remove ? [remove] : []), ...(detach ? [detach] : []));
  container.append(primary,styles);container.hidden=true;
  function refreshColors() { for (const choice of palette.querySelectorAll('[data-color]')) choice.setAttribute('aria-pressed', String(choice.dataset.color === color)); }
  function position(rect, bounds) {
    const viewport = window.visualViewport;
    const left = bounds?.left ?? viewport?.offsetLeft ?? 0;
    const top = bounds?.top ?? viewport?.offsetTop ?? 0;
    const width = bounds?.width ?? viewport?.width ?? window.innerWidth;
    const height = bounds?.height ?? viewport?.height ?? window.innerHeight;
    const uiScale = Number(document.body.dataset.uiScale) || document.body.getBoundingClientRect().width / document.body.offsetWidth || 1;
    container.style.maxWidth = Math.max(1, width - 16) / uiScale + 'px';
    container.style.maxHeight = bounds ? Math.max(1, height - 16) / uiScale + 'px' : '';
    container.style.overflowY = '';
    const box = container.getBoundingClientRect();
    const x = Math.max(left + 8, Math.min(left + width - box.width - 8, rect.left));
    let y = Math.max(top + 8, Math.min(top + height - box.height - 8, rect.top));
    const point = rect.avoid;
    if (point && point.x >= x-4 && point.x <= x+box.width+4 && point.y >= y-4 && point.y <= y+box.height+4) {
      const above=point.y-top-16, below=top+height-point.y-16;
      if (above >= box.height) y = point.y-box.height-8;
      else if (below >= box.height) y = point.y+8;
      else {
        container.style.maxHeight = Math.max(1, above, below)/uiScale+'px';
        container.style.overflowY = 'auto';
        y = above > below ? top+8 : point.y+8;
      }
    }
    container.style.left = x / uiScale + 'px';
    container.style.top = y / uiScale + 'px';
  }
  function setAppearance({color:nextColor,style:nextStyle}) {
    if(/^#[\da-f]{6}$/i.test(nextColor||''))color=nextColor.toLowerCase();
    if(Object.hasOwn(LEAF_STYLES,nextStyle))style=nextStyle;
    refreshColors();refreshStyle();
  }
  return {
    setColors, setAppearance, position,
    show({color: nextColor, style: nextStyle, locateEnabled = false, linkTarget = false, deleteVisible = false, textActions = true, detachEnabled = false, bounds, rect = {left: 8, top: 8}} = {}) {
      setAppearance({color:nextColor,style:nextStyle});
      if(locate){locate.disabled=!locateEnabled;locate.title=linkTarget?'定位链接控件':locateEnabled?'定位批注文字':'此批注暂无正文';locate.setAttribute('aria-label',locate.title);}
      copy.disabled=!textActions;
      copy.title=textActions?'复制选中文字':'此标记没有可复制的原文';
      for(const button of styles.children){
        button.disabled=!textActions;
        button.title=textActions?LEAF_STYLES[button.dataset.style]:'此样式仅适用于文字高亮';
      }
      if(remove)remove.hidden=!deleteVisible;
      if(relink)relink.hidden=!deleteVisible;
      if(detach){detach.hidden=!deleteVisible;detach.disabled=!detachEnabled;detach.title=linkTarget?'断开与链接控件的关联，保留两者':detachEnabled?'仅断开链接，保留原文标记，正文与引用在原位转为无源批注':'此标记暂无正文，没有可断开的批注框链接';}
      container.hidden = false;
      position(rect, bounds);
    },
    hide() { if(!container.hidden)shownFor++;container.hidden = true; },
  };
}
import {sampleColor,samplerButton} from './color-sampler.js';
