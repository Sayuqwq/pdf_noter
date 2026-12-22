import {readingBounds} from './view-rotation.js';
import './note-editor/rich-text.js';
import {attachComposerPlacement,attachEditorViewport} from './editor-viewport.js';
import {CARD_ZOOM_PERCENT,cardZoomLevel} from './card-dom.js';
import {captureBodyScroll, restoreBodyScroll,placeReadingCaret} from './body-scroll-position.js';
import './note-editor/table.js';
import './note-editor/markdown.js';
import './note-editor/editing.js';
import { hydrateFlowcharts, flowchartStyles } from './flowcharts.js';
import {LEAF_COLORS} from './annotation-palette.js';
import {PDF_HIGHLIGHT_STYLES} from './leaf-highlight.js';
import {attachLineClipboard} from './editor-clipboard.js';
import {attachTextDrag} from './editor-text-drag.js';
import {attachMarkdownLineEditing} from './editor-line-join.js';
import {attachMarkdownLineBreak} from './editor-line-break.js';
import {attachInlinePointer} from './editor-inline-pointer.js';
import {attachEditorCarets} from './editor-carets.js';
import {externalPasteHtml, semanticPasteSource} from './editor-paste.js';
import {attachEditorImages} from './editor-images.js';

const R = globalThis.LeafRichText;
const T = globalThis.LeafTables;
const M = globalThis.LeafMarkdown;
const ME = globalThis.LeafMarkdownEditor;
export {LEAF_COLORS} from './annotation-palette.js';
// LeafCore.STYLES; keep the existing PDF `underline` name for the source `bold`.
export const LEAF_STYLES = PDF_HIGHLIGHT_STYLES;

function node(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text != null) element.textContent = text;
  return element;
}

export function renderAnnotationContent(container, record) {
  const scope = container.getRootNode();
  if (!scope.querySelector?.('style[data-leaf-typography]')) {
    const style = node('style'); style.dataset.leafTypography = ''; style.textContent = R.styles + M.styles + flowchartStyles;
    (scope.head || (scope.nodeType === 11 ? scope : container.ownerDocument.head)).append(style);
  }
  container.classList.add('leafnote-richtext');
  // Older saves can contain the literal delimiters in their reading HTML.
  // Re-render those records from their editable source without saving a migration.
  const hasPaddedMarker=/(?:\*{1,3}|_{1,3}|~~|==)(?:[ \t\u00a0]|&nbsp;)|(?:[ \t\u00a0]|&nbsp;)(?:\*{1,3}|_{1,3}|~~|==)/i;
  if(record.commentSource && hasPaddedMarker.test(record.commentHtml||'')){
    const source=container.ownerDocument.createElement('div');
    M.source(source,record);
    record={...record,commentHtml:R.html(M.render(source))};
  }
  R.render(container,record);
  for (const table of container.querySelectorAll('table')) {
    const wrapper = node('div', 'table-scroll'); table.before(wrapper); wrapper.append(table);
  }
  return hydrateFlowcharts(container);
}

export {hasAnnotationContent} from './annotation-links.js';

export function createAnnotationEditor(container, {
  onChange = () => {}, onDelete = () => {}, onClose = () => {},
  onError = () => {}, readExplorerFiles = () => null, onPending = () => {}, onResize = () => {}, onLocate = () => {},
  palette = LEAF_COLORS, bodyViewport = null, workspace = null, getResizeBounds, onCardZoom,
} = {}) {
  const root = node('section', 'leaf-annotation-editor');
  const style = node('style');
  style.textContent = R.styles + M.styles;
  const header = node('div', 'annotation-header');
  const dot = node('span', 'annotation-dot');
  const title = node('strong', 'annotation-summary', '批注');
  const quote = node('details', 'annotation-quote');
  quote.append(node('summary', '', '查看原文摘录'));
  const quoteText = node('blockquote');
  quote.append(quoteText);
  const controls = node('div', 'color-controls');
  const colors = node('div', 'leaf-colors');
  const custom = node('input');
  custom.type = 'color'; custom.title = '自定义颜色'; custom.setAttribute('aria-label', '自定义颜色');
  const styles = node('select'); styles.setAttribute('aria-label', '标注样式');
  for (const [value, label] of Object.entries(LEAF_STYLES)) {
    const option = node('option', '', label); option.value = value; styles.append(option);
  }
  const inkControls = node('label', 'annotation-ink-controls', '原文字色');
  const inkMode = node('select'); inkMode.setAttribute('aria-label', '原文字色');
  for (const [value, label] of [['auto', '自动'], ['#000000', '黑色'], ['#ffffff', '白色'], ['custom', '自定义']]) {
    const option = node('option', '', label); option.value = value; inkMode.append(option);
  }
  const inkColor = node('input'); inkColor.type = 'color'; inkColor.value = '#172b27';
  inkColor.title = '自定义原文字色'; inkColor.setAttribute('aria-label', '自定义原文字色'); inkColor.hidden = true;
  inkControls.append(inkMode, inkColor);
  let inkModeChanged = false;
  inkMode.addEventListener('change', () => { inkModeChanged = true; inkColor.hidden = inkMode.value !== 'custom'; schedule(); });
  inkColor.addEventListener('input', schedule);
  const shell = node('div', 'rich-shell');
  let editor = null, controller = null, carets=null, current = null, timer = null, bookmark = null, destroyed = false;
  let baseline = null, entryRecord = null, entryView = null;
  let selectedCode = null, selectedTable = null, historyCode = null, previewTimer = null;
  const formats = node('div', 'format-toolbar'); formats.setAttribute('role', 'toolbar'); formats.setAttribute('aria-label', '批注格式');
  const footer = node('div', 'annotation-footer');
  const selection = () => root.getRootNode().getSelection?.() || document.getSelection();
  function report(error) { onError(error); }
  function button(text, label, action, className = '') {
    const element = node('button', className, text); element.type = 'button'; element.title = label; element.setAttribute('aria-label', label);
    element.addEventListener('click', event => { event.preventDefault(); event.stopPropagation(); try { Promise.resolve(action(event)).catch(report); } catch (error) { report(error); } });
    return element;
  }
  function read() {
    if (!current || !controller) return null;
    const content = M.validate(controller.read());
    const appearance = {color: custom.value, style: styles.value, textColor: inkMode.value === 'custom' ? inkColor.value : inkMode.value};
    const encoded = JSON.stringify(content);
    const record = {...current};
    // Preserve the three stored representations and absent optional fields on a round trip.
    if (entryView && encoded === entryView.content) {
      for (const key of ['comment','commentHtml','commentSource']) {
        if (Object.hasOwn(entryRecord,key)) record[key] = entryRecord[key]; else delete record[key];
      }
    } else if (encoded !== baseline?.content) Object.assign(record,content);
    for (const [key,value] of Object.entries(appearance)) {
      if (key === 'textColor' && inkModeChanged && !Object.hasOwn(entryRecord,key)) record[key] = value;
      else if (entryView?.appearance[key] === value && !Object.hasOwn(entryRecord,key)) delete record[key];
      else record[key] = entryView?.appearance[key] === value ? entryRecord[key] : value;
    }
    return record;
  }
  function flush() {
    clearTimeout(timer); timer = null;
    if (!current || !controller || controller.composing) return;
    const record = read();
    const changed = ['comment', 'commentHtml', 'commentSource', 'color', 'style', 'textColor'].some(key => record[key] !== current[key]);
    if (changed) {
      const result = onChange({...record});
      if (result && typeof result.then === 'function') {
        const nextBaseline = snapshot();
        return result.then(() => { if (current?.id === record.id) { current = record; baseline = nextBaseline; } });
      }
    }
    current = record;
    baseline = snapshot();
  }
  function schedule() { clearTimeout(timer); timer = setTimeout(() => { try { Promise.resolve(flush()).catch(report); } catch (error) { report(error); } }, 280); }
  function snapshot() { return {content: JSON.stringify(M.validate(controller.read())), appearance: {color:custom.value, style:styles.value, textColor:inkMode.value === 'custom' ? inkColor.value : inkMode.value}}; }
  let selectingPointer=null;
  function captureBookmark() {
    const sel=selection();
    if(!editor||!sel?.rangeCount||!editor.contains(sel.anchorNode))return;
    const range=sel.getRangeAt(0).cloneRange();
    const backward=sel.anchorNode===range.endContainer && sel.anchorOffset===range.endOffset;
    if(!editor.contains(sel.focusNode)){
      if(selectingPointer===null)return;
      if(backward)range.setStart(editor,0);else range.setEnd(editor,editor.childNodes.length);
    }
    bookmark={range,backward};
  }
  function releaseSelection(event){
    if(event.pointerId!==selectingPointer)return;
    captureBookmark();selectingPointer=null;
  }
  function cancelSelection(){selectingPointer=null;}
  window.addEventListener('pointerup',releaseSelection,true);
  window.addEventListener('pointercancel',cancelSelection,true);
  window.addEventListener('blur',cancelSelection);
  function remember() {
    captureBookmark();
    codeTools(); layout(); refreshPreview();
  }
  function revealSelection() {
    if(selectingPointer!==null)captureBookmark();
    if (!root.hidden && editor && root.getRootNode().activeElement === editor) controller?.reveal();
  }
  document.addEventListener('selectionchange', revealSelection);
  function restore() {
    const saved=bookmark;
    editor.focus({preventScroll:true});
    const selected=selection(),r=saved?.range;
    if(r && editor.contains(r.commonAncestorContainer)){
      if(saved.backward)selected.setBaseAndExtent(r.endContainer,r.endOffset,r.startContainer,r.startOffset);
      else {selected.removeAllRanges();selected.addRange(r.cloneRange());}
    }
    else { const range = document.createRange(); range.selectNodeContents(editor); range.collapse(false); selected.removeAllRanges(); selected.addRange(range); }
  }
  function format(text, label, action, cls = '') {
    const item = button(text, label, action, 'format-button ' + cls);
    item.addEventListener('pointerdown', event => {captureBookmark();event.preventDefault();}); formats.append(item); return item;
  }
  function setColors(values) {
    colors.replaceChildren();
    for (const color of values) {
      const choice = button('', '颜色 ' + color, () => { custom.value = color; updateColors(); schedule(); }, 'leaf-color');
      choice.style.background = color; choice.dataset.color = color; colors.append(choice);
    }
    updateColors();
  }
  setColors(palette);
  function updateColors() {
    dot.style.background = custom.value;
    root.style.setProperty('--mark', custom.value);
    for (const choice of colors.children) choice.setAttribute('aria-pressed', String(choice.dataset.color === custom.value));
  }
  custom.addEventListener('input', () => { updateColors(); schedule(); });
  styles.addEventListener('change', schedule);
  const locate=button('定位原文','定位原文',()=>onLocate(current.id),'editor-locate');
  locate.addEventListener('pointerdown',event=>event.preventDefault());
  header.append(dot, title, locate, button('×', '关闭批注编辑器', () => { flush(); onClose(); }, 'editor-close'));
  function pickInto(input,initial) {
    const id=current?.id;
    return sampleColor(value=>{
      if(!root.isConnected||id!==current?.id)return;
      if(input===inkColor){inkMode.value='custom';inkColor.hidden=false;}
      input.value=value;input.dispatchEvent(new Event('input'));
    },initial);
  }
  // The color well opens the RGB palette; the adjacent eyedropper samples the screen.
  for(const input of [custom,inkColor])input.addEventListener('click',event=>{
    if(!window.__pdfNoterNativeExitReady || window.pdfNoterLinux)return;
    event.preventDefault();
    pickInto(input,input.value);
  });
  controls.append(colors, custom, samplerButton('取标记颜色',()=>pickInto(custom)), styles);
  const inkSampler=samplerButton('取原文字色',()=>pickInto(inkColor));
  inkControls.append(inkSampler);
  const appearanceRow=node('div','annotation-appearance');
  appearanceRow.append(inkControls);
  const zoom=node('div','card-zoom'),percent=node('span','card-zoom-value');
  zoom.setAttribute('role','group');zoom.setAttribute('aria-label','批注框缩放');
  zoom.append(node('span','','缩放'));
  function showZoom(level) {
    for(const choice of zoom.querySelectorAll('button'))choice.setAttribute('aria-pressed',String(Number(choice.dataset.level)===level));
    percent.textContent=CARD_ZOOM_PERCENT[level-1]+'%';
  }
  if(onCardZoom){
    CARD_ZOOM_PERCENT.forEach((value,i)=>{
      const level=i+1;
      const choice=button(String(level),`批注框缩放 ${level} 级 · ${value}%`,()=>{
        if(choice.getAttribute('aria-pressed')==='true')return;
        onCardZoom(level);
        showZoom(level);
      });
      choice.dataset.level=String(level);
      choice.addEventListener('pointerdown',event=>event.preventDefault());
      zoom.append(choice);
    });
    zoom.append(percent);
    appearanceRow.append(zoom);
  }
  const linkBox = node('div', 'link-editor'); linkBox.hidden = true;
  const linkInput = node('input'); linkInput.type = 'url'; linkInput.placeholder = 'https://…'; linkInput.setAttribute('aria-label', '链接地址');
  const tableMenu = node('div', 'annotation-table-menu'); tableMenu.hidden = true; tableMenu.setAttribute('role', 'menu'); tableMenu.setAttribute('aria-label', '表格操作'); document.body.append(tableMenu);
  const caretLayer = node('div', 'annotation-caret-layer'); document.body.append(caretLayer);
  let menuPoint = null;
  const screenScale = () => readingBounds(container).width / (container.offsetWidth || 1);
  // The block caret uses viewport coordinates and lives outside the transformed canvas.
  function layout() {
    if (destroyed || !editor) return;
    const scale=screenScale(), ui=Number(document.body.dataset.uiScale)||1;
    if (!scale) return;
    controller?.reveal();
    const caret=shell.querySelector('.leafnote-block-caret') || caretLayer.querySelector('.leafnote-block-caret');
    caretLayer.style.zoom=1/ui;
    carets?.paint();
    if (caret) {
      if (caret.parentNode!==caretLayer) caretLayer.append(caret);
      caret.style.width=`${18*scale}px`;caret.style.height=`${2*scale}px`;
    }
    if (!tableMenu.hidden && menuPoint) {
      tableMenu.style.transform=`scale(${scale/ui})`;
      tableMenu.style.maxHeight=Math.max(0,(innerHeight-24)/scale)+'px';
      tableMenu.style.maxWidth=Math.max(0,(innerWidth-24)/scale)+'px';
      const origin=container.getBoundingClientRect(),box=tableMenu.getBoundingClientRect();
      const x=origin.left+menuPoint.x*scale,y=origin.top+menuPoint.y*scale;
      tableMenu.style.left=Math.max(12,Math.min(x,innerWidth-box.width-12))/ui+'px';
      tableMenu.style.top=Math.max(12,Math.min(y,innerHeight-box.height-12))/ui+'px';
    }
  }
  const caretObserver=new MutationObserver(()=>{if(shell.querySelector('.leafnote-block-caret'))layout();});
  const sizeObserver=new ResizeObserver(onResize);sizeObserver.observe(root);
  document.addEventListener('scroll',layout,true);
  window.addEventListener('resize',layout);
  const preview = node('section', 'flowchart-editor-preview'); preview.hidden = true; preview.setAttribute('aria-label', '流程图预览');
  const previewBody = node('div'); preview.append(node('div', 'flowchart-preview-title', '流程图预览'), previewBody);
  let previewCode = null, previewKey = '';
  function refreshPreview() {
    if (!editor || !controller) return;
    const s = selection(), pre = !selectedTable && !controller.atBlockEdge() && document.activeElement === editor && s?.rangeCount ? (R.selectedCodeBlock(editor, s, selectedCode) || R.codeAt(editor, s)) : null;
    const active = pre?.getAttribute('data-leafnote-flowchart') === 'true' ? pre : null, source = active ? R.codeText(active) : '';
    if (active === previewCode && source === previewKey) return;
    clearTimeout(previewTimer); previewCode = active; previewKey = source; preview.hidden = true; previewBody.replaceChildren();
    if (active) previewTimer = setTimeout(() => { if (!active.isConnected || previewCode !== active || R.codeText(active) !== source) return; const view = node('div'); previewBody.append(view); preview.hidden = false; void globalThis.LeafFlowcharts.render(view, source, 15); }, 180);
  }
  let codeSelect, flowButton;
  function codeTools(resetTable = false) {
    if (!editor || !controller || !codeSelect) return;
    selectedTable = resetTable ? null : T.selectedTable(editor, selection(), selectedTable);
    if (selectedTable) selectedCode = null;
    if (selectedCode && !editor.contains(selectedCode)) selectedCode = R.codeAt(editor, selection());
    selectedCode = selectedTable ? null : R.selectedCodeBlock(editor, selection(), selectedCode);
    for (const pre of editor.querySelectorAll('[data-leafnote-code-selected]')) if (pre !== selectedCode) pre.removeAttribute('data-leafnote-code-selected');
    selectedCode?.setAttribute('data-leafnote-code-selected', 'true');
    for (const table of editor.querySelectorAll('[data-leafnote-table-selected]')) if (table !== selectedTable) table.removeAttribute('data-leafnote-table-selected');
    selectedTable?.setAttribute('data-leafnote-table-selected', 'true');
    const pre = selectedCode || R.codeAt(editor, selection()), table = selectedTable || (!pre && T.current(editor, selection())?.table);
    codeSelect.disabled = !(pre || table); codeSelect.setAttribute('aria-pressed', String(!!(selectedCode || selectedTable))); codeSelect.setAttribute('aria-label', table ? '选择整个表格' : '选择整个代码块');
    codeSelect.title = table ? '选择整个表格后，按 Ctrl+C 复制表格' : '光标放入代码块后可选中整块：Tab 缩进，Shift+Tab 取消缩进；点击文字可缩进代码行';
    const flow = R.codeAt(editor, selection())?.getAttribute('data-leafnote-flowchart') === 'true'; flowButton.setAttribute('aria-pressed', String(flow)); flowButton.classList.toggle('active', flow);
    const cell = selectedTable ? null : T.current(editor, selection())?.cell;
    for (const old of editor.querySelectorAll('[data-leafnote-active]')) if (old !== cell) old.removeAttribute('data-leafnote-active'); cell?.setAttribute('data-leafnote-active', '');
  }
  function command(name, value) {
    restore(); const inline = {bold:['**','strong'], italic:['*','em'], strikeThrough:['~~','s'], highlight:['==','mark']};
    if (name === 'insertText' && carets.extra().length) carets.insert(value);
    else if (inline[name]) controller.inline(...inline[name]);
    else controller.native(() => { if (name !== 'formatBlock' || !R.formatCode(editor, selection(), value)) document.execCommand(name, false, value); if (name === 'formatBlock') selectedCode = null; });
    remember(); schedule();
  }
  function selectWholeTable(table = selectedTable || T.current(editor, selection())?.table) {
    if (!table || !editor.contains(table)) return; selectedCode = null; selectedTable = table; editor.focus({preventScroll:true}); const range = document.createRange(); range.selectNode(table); selection().removeAllRanges(); selection().addRange(range); remember();
  }
  function showTableMenu(x, y) {
    tableMenu.hidden = false; const at = T.current(editor, selection());
    for (const item of tableMenu.querySelectorAll('button')) { const name = item.dataset.action; item.disabled = !at || (name === 'row-up' && at.row < 2) || (name === 'row-down' && (at.row === 0 || at.row === at.table.rows.length - 1)) || (name === 'col-left' && at.col === 0) || (name === 'col-right' && at.col === at.table.rows[at.row].cells.length - 1); }
    const box=container.getBoundingClientRect(),scale=screenScale();
    menuPoint={x:(x-box.left)/scale,y:(y-box.top)/scale};layout();
  }
  format('☑', '任务列表', () => { command('insertUnorderedList'); const s = selection(), range = s?.rangeCount ? s.getRangeAt(0) : null; for (const li of editor.querySelectorAll('li')) if (range?.intersectsNode(li)) li.dataset.checked = 'false'; remember(); schedule(); });
  format('☷', '无序列表', () => command('insertUnorderedList'));
  format('≡₁', '有序列表', () => command('insertOrderedList'));
  format('H₂', '二级标题', () => command('formatBlock', 'h2'), 'heading');
  format('H₃', '三级标题', () => command('formatBlock', 'h3'), 'heading');
  format('正文', '正文', () => command('formatBlock', 'p'), 'heading');
  format('—', '分隔线', () => command('insertHorizontalRule'));
  format('代码', '代码块', () => { restore(); command('formatBlock', R.codeAt(editor, selection()) ? 'p' : 'pre'); }, 'heading');
  codeSelect = format('整块', '选择整个代码块', () => { const pre = selectedCode || R.codeAt(editor, selection()); if (!pre || selectedTable) { selectWholeTable(); return; } selectedTable = null; selectedCode = pre; editor.focus({preventScroll:true}); const range = document.createRange(); range.selectNode(pre); selection().removeAllRanges(); selection().addRange(range); remember(); }, 'heading code-block-select'); codeSelect.disabled = true; codeSelect.setAttribute('aria-pressed', 'false');
  flowButton = format('流程图', '流程图', () => { restore(); controller.native(() => R.toggleFlowchart(editor, selection())); selectedCode = null; remember(); schedule(); }, 'heading'); flowButton.title = '插入流程图，或在流程图与普通代码块之间切换';
  format('↗', '插入链接', () => { remember(); linkBox.hidden = !linkBox.hidden; if (!linkBox.hidden) linkInput.focus(); });
  linkBox.append(linkInput, button('插入', '插入链接地址', () => { const url = linkInput.value.trim(); let parsed; try { parsed = new URL(url); } catch { throw new Error('请输入完整链接地址。'); } if (!['http:', 'https:', 'file:', 'mailto:', 'codex:'].includes(parsed.protocol)) throw new Error('不支持这种链接地址。'); restore(); controller.link(url); remember(); schedule(); linkBox.hidden = true; }, 'subtle'));
  format('B', '加粗', () => command('bold'), 'bold');
  const italic = format('I', '斜体', () => command('italic')); italic.style.fontStyle = 'italic';
  const strike = format('S', '删除线', () => command('strikeThrough')); strike.style.textDecoration = 'line-through';
  format('==', '文字高亮', () => command('highlight'));
  format('‹›', '行内代码', () => { restore(); controller.inline('`', 'code'); remember(); schedule(); });
  format('%%', '注释', () => { restore(); controller.native(() => R.toggleComment(editor, selection()), true); remember(); schedule(); });
  const tableButton = format('▦', '插入或编辑表格', event => { restore(); if (selectedTable && !T.current(editor, selection())) { const cell = selectedTable.rows[0]?.cells[0]; if (cell) { const range = document.createRange(); range.selectNodeContents(cell); range.collapse(true); selection().removeAllRanges(); selection().addRange(range); selectedTable = null; remember(); } } if (T.current(editor, selection())) { if (tableMenu.hidden) { const rect = event.currentTarget.getBoundingClientRect(); showTableMenu(rect.left, rect.bottom + 4); } else tableMenu.hidden = true; } else { controller.native(() => T.create(editor, selection())); remember(); schedule(); } });
  function menuItem(name, label, action) { const item = button(label, label, action); item.dataset.action = name; item.setAttribute('role', 'menuitem'); item.addEventListener('pointerdown', event => event.preventDefault()); tableMenu.append(item); }
  menuItem('select-table', '选择整个表格', () => { restore(); selectWholeTable(); tableMenu.hidden = true; });
  for (const [name, label] of [['row-before','在上方插入行'],['row-after','在下方插入行'],['col-before','在左侧插入列'],['col-after','在右侧插入列'],['row-up','上移当前行'],['row-down','下移当前行'],['col-left','左移当前列'],['col-right','右移当前列'],['align-left','列左对齐'],['align-center','列居中'],['align-right','列右对齐'],['sort-asc','按当前列升序'],['sort-desc','按当前列降序'],['row-delete','删除当前行'],['col-delete','删除当前列'],['delete-table','删除表格'],['paragraph-after','表格后添加段落']]) menuItem(name, label, () => { restore(); controller.native(() => T.action(editor, selection(), name)); tableMenu.hidden = true; remember(); schedule(); });
  tableMenu.append(node('div', 'table-help', 'Tab 切换单元格 · Enter 下一行 · Shift+Enter 格内换行'));
  format('Tab', '插入制表符', () => command('insertText', '\t'), 'heading');
  format('↶', '撤销 Ctrl+Z', () => { restore(); editor.dispatchEvent(new KeyboardEvent('keydown', {key:'z', ctrlKey:true, bubbles:true, cancelable:true})); remember(); });
  format('↷', '重做 Ctrl+Shift+Z', () => { restore(); editor.dispatchEvent(new KeyboardEvent('keydown', {key:'z', shiftKey:true, ctrlKey:true, bubbles:true, cancelable:true})); remember(); });
  let inlineImages;
  format('图片', '插入图片', () => { restore(); inlineImages.choose(); });
  footer.append(button('删除', '删除批注框，保留原文标记或图片', () => { clearTimeout(timer); timer = null; return onDelete(current.id); }, 'danger'), node('span', 'annotation-save-hint', 'Ctrl+S 保存 · Esc 完成编辑'));
  shell.append(formats, linkBox); root.append(style, header, quote, controls, appearanceRow, shell, preview, footer); container.append(root); root.hidden = true;
  root.addEventListener('keydown', event => {
    event.stopPropagation();
    if (event.key === 'Escape' && !event.isComposing) { event.preventDefault(); if (!tableMenu.hidden) { tableMenu.hidden = true; return; } if (!linkBox.hidden) { linkBox.hidden = true; return; } if(carets?.single())return; try { flush(); onClose(); } catch (error) { report(error); } }
  });
  function dismissMenu(event) { if (!tableMenu.contains(event.target) && event.target !== tableButton) tableMenu.hidden = true; }
  document.addEventListener('pointerdown', dismissMenu);
  tableMenu.addEventListener('keydown', event => { if (event.key === 'Escape' && !event.isComposing) { event.preventDefault(); event.stopPropagation(); tableMenu.hidden = true; editor?.focus({preventScroll:true}); } });
  let viewportSizing;
  function mountEditor(record) {
    viewportSizing?.destroy(); carets?.destroy(); controller?.destroy(); shell.querySelector('.editor-body-viewport')?.remove(); editor?.remove(); bookmark = null; selectingPointer=null;
    editor = node('div', 'rich-editor leafnote-richtext'); editor.contentEditable = 'true'; editor.setAttribute('role', 'textbox'); editor.setAttribute('aria-label', '批注内容'); editor.setAttribute('aria-multiline', 'true'); editor.dataset.placeholder = '写下你的理解、疑问或补充…';
    M.source(editor, record); shell.prepend(editor);
    viewportSizing=attachEditorViewport(container, editor, bodyViewport, onResize,workspace,placement,getResizeBounds);
    caretObserver.disconnect();caretObserver.observe(editor.parentElement,{childList:true});
    controller = ME.attach(editor, {selection, onChange: () => { remember(); schedule(); }, onError: report, clipboardBlock: () => T.selectedTable(editor, selection(), selectedTable)});
    inlineImages = attachEditorImages(editor,{controller,readExplorerFiles,onPending,onError:report});
    carets=attachEditorCarets(editor,{selection,controller,caretLayer,onError:report});
    attachMarkdownLineEditing(editor, {selection, controller, onError: report, blockSelected: () => !!(selectedCode || selectedTable)});
    attachMarkdownLineBreak(editor, {selection, controller, onError: report});
    attachInlinePointer(editor, {selection, controller, onCaret: remember});
    attachLineClipboard(editor,{selection,controller,clipboardBlock:()=>T.selectedTable(editor,selection(),selectedTable),onError:report});
    editor.addEventListener('keyup', event => { if (/^(Arrow|Home$|End$|Page)/.test(event.key || '')) selectedTable = null; if (historyCode && ['z','y'].includes(event.key?.toLowerCase())) { const saved = historyCode; historyCode = null; const blocks = [...editor.querySelectorAll('pre')], pre = blocks[saved.index]; if (blocks.length === saved.count && pre && R.codeText(pre) === saved.text) { selectedCode = pre; const range = document.createRange(); range.selectNode(pre); selection().removeAllRanges(); selection().addRange(range); } } remember(); });
    for (const type of ['pointerup', 'focusin', 'focusout']) editor.addEventListener(type, remember);
    editor.addEventListener('pointerdown', event => { if(event.isPrimary && event.button===0)selectingPointer=event.pointerId; selectedCode = null; selectedTable = null; codeTools(true); });
    editor.addEventListener('contextmenu', event => { const cell = event.target.closest('td,th'); if (!cell || !editor.contains(cell)) return; event.preventDefault(); if (T.current(editor, selection())?.cell !== cell) { const range = document.createRange(); range.selectNodeContents(cell); range.collapse(true); selection().removeAllRanges(); selection().addRange(range); } remember(); showTableMenu(event.clientX, event.clientY); });
    editor.addEventListener('input', () => { R.markIndents(editor); remember(); schedule(); });
    editor.addEventListener('paste', event => {
      event.preventDefault(); remember(); restore();
      const html = event.clipboardData?.getData('text/html') || '', text = event.clipboardData?.getData('text/plain') || '';
      try {
        const plain = controller.consumePlainPaste();
        controller.native(() => {
          if (R.codeAt(editor, selection())) { M.fromClipboard('', text, true); document.execCommand('insertText', false, text); return; }
          let own; if (!plain) { try { own = JSON.parse(event.clipboardData?.getData(M.clipboardType) || 'null'); } catch {} }
          let clean;
          if (own?.version === 1 && typeof own.source === 'string') { M.validate({commentSource: own.source}); const holder = node('div'); M.source(holder, {commentSource: own.source}); clean = R.html(holder); }
          else {
            if (!plain && (R.pasteFlowchart(editor, selection(), text) || T.paste(editor, selection(), html, text,
              content => semanticPasteSource(content, M, !html && /\|[ \t]*:?-{2,}/.test(text))))) return;
            clean = externalPasteHtml(html, text, plain, editor.ownerDocument, M, R);
          }
          if (own?.version === 1 && !plain && T.paste(editor, selection(), clean, text)) return;
          if (!R.pasteCode(editor, selection(), clean, text)) document.execCommand('insertHTML', false, clean);
        }); remember(); schedule();
      } catch (error) { report(error); }
    });
    attachTextDrag(editor, {selection, controller, caretLayer, onError: report});
    editor.addEventListener('keydown', event => {
      try {
        codeTools();
        if (event.isComposing) return;
        if (selectedCode && (event.ctrlKey || event.metaKey) && !event.altKey && ['z','y'].includes(event.key.toLowerCase())) { const blocks = [...editor.querySelectorAll('pre')]; historyCode = {index:blocks.indexOf(selectedCode), count:blocks.length, text:R.codeText(selectedCode)}; }
        if ((selectedCode || selectedTable) && ['ArrowLeft','ArrowRight'].includes(event.key) && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
          event.preventDefault(); const block=selectedTable||selectedCode,after=event.key==='ArrowRight',scroll=editor.scrollTop;
          selectedCode=selectedTable=historyCode=null;controller.blockEdge(block,after);
          // The original editor scrolls in screen pixels. Convert the reveal
          // distance to local scroll units after canvas/UI/mode scaling.
          editor.scrollTop=scroll;
          const scale=screenScale(),box=readingBounds(block),view=readingBounds(editor),y=after?box.bottom:box.top,margin=8*scale;
          if(y<view.top+margin)editor.scrollTop+=(y-view.top-margin)/scale;
          else if(y>view.bottom-margin)editor.scrollTop+=(y-view.bottom+margin)/scale;
          remember();
        }
        else if (selectedCode && ['Backspace','Delete'].includes(event.key) && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) { event.preventDefault(); controller.native(() => R.removeCodeBlock(editor, selection(), selectedCode)); selectedCode = null; remember(); schedule(); }
        else if (selectedCode && event.key === 'Tab' && !event.ctrlKey && !event.metaKey && !event.altKey) { event.preventDefault(); restore(); controller.native(() => { selectedCode = R.indentCodeBlock(editor, selection(), selectedCode, event.shiftKey) || selectedCode; }); remember(); schedule(); }
        else if (!R.codeAt(editor, selection()) && T.current(editor, selection()) && ['Tab','Enter'].includes(event.key) && controller.native(() => T.key(editor, selection(), event))) { remember(); schedule(); }
        else if (event.key === 'Tab' && !event.ctrlKey && !event.metaKey && !event.altKey) { event.preventDefault(); remember(); restore(); controller.native(() => R.indent(editor, selection(), event.shiftKey)); remember(); schedule(); }
        else if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') { event.preventDefault(); flush(); onClose(); }
      } catch (error) { report(error); }
    });
  }
  const placement=workspace&&attachComposerPlacement(container,workspace,bodyViewport,()=>{
    if(!tableMenu.hidden||caretLayer.querySelector('.leafnote-block-caret:not([hidden])'))layout();
  },onResize);
  return {
    place:placement?.place,
    syncCardViewport:scroll=>viewportSizing?.syncCardViewport(scroll),
    pasteExplorerImages:() => inlineImages.pasteExplorer(),
    get insertingImages() { return inlineImages?.pending; },
    edit(record) {
      if (destroyed) throw new Error('编辑器已销毁。');
      flush(); current = {...record}; entryRecord = current; baseline = entryView = null; selectedCode = selectedTable = historyCode = null; tableMenu.hidden = linkBox.hidden = true; clearTimeout(previewTimer); previewCode = null; previewKey = ''; preview.hidden = true; previewBody.replaceChildren(); root.hidden = false;
      inkModeChanged = false;
      showZoom(cardZoomLevel(record));
      title.textContent = record.type === 'image' ? '图片批注' : '批注';
      locate.disabled=record.type==='text'||!record.rects?.length;
      locate.textContent=record.type==='image'?'定位图片':'定位原文';
      locate.setAttribute('aria-label',locate.textContent);
      locate.title=locate.disabled?'此批注没有对应的 PDF 原文':locate.textContent;
      quoteText.textContent = record.quote || ''; quote.hidden = !record.quote; quote.open = false;
      custom.value = /^#[\da-f]{6}$/i.test(record.color || '') ? record.color : LEAF_COLORS[0];
      const ink = /^#[\da-f]{6}$/i.test(record.textColor || '') ? record.textColor.toLowerCase() : 'auto';
      inkMode.value = ['auto', '#000000', '#ffffff'].includes(ink) ? ink : 'custom';
      inkColor.value = ink === 'auto' ? '#172b27' : ink; inkColor.hidden = inkMode.value !== 'custom';
      styles.disabled=inkMode.disabled=inkColor.disabled=inkSampler.disabled=['region','ink','image'].includes(record.type);
      styles.value = Object.hasOwn(LEAF_STYLES, record.style) ? record.style : 'light'; updateColors(); mountEditor(record); baseline = entryView = snapshot();
    },
    focus() { editor?.focus({preventScroll: true}); },
    restoreOpeningScroll(anchor) {
      restoreBodyScroll(editor,bodyViewport?.position);
      const caret=selection();
      if(anchor){placeReadingCaret(editor,anchor,caret);remember();}
      controller.reveal();
      viewportSizing?.finishOpening();
      // The same part of a rendered diagram can be far below the first source line.
      // Reveal the insertion point inside the text field without scrolling the PDF.
      if(anchor?.diagram==null||!caret.rangeCount||!editor.contains(caret.focusNode))return;
      const line=readingBounds(caret.getRangeAt(0)),view=readingBounds(editor);
      if(!line.height||!view.height)return;
      const scale=view.height/parseFloat(getComputedStyle(editor).height);
      if(line.bottom<=view.top)editor.scrollTop+=(line.top-view.top)/scale;
      else if(line.top>=view.bottom)editor.scrollTop+=(line.bottom-view.bottom)/scale;
    },
    scrollPosition() { return captureBodyScroll(editor); },
    setColors,
    layout,
    read,
    flush,
    destroy() { if (destroyed) return; try { flush(); } catch (error) { report(error); } destroyed = true; placement?.destroy(); viewportSizing?.destroy(); clearTimeout(timer); clearTimeout(previewTimer); carets?.destroy(); controller?.destroy(); caretObserver.disconnect(); sizeObserver.disconnect(); window.removeEventListener('pointerup',releaseSelection,true);window.removeEventListener('pointercancel',cancelSelection,true);window.removeEventListener('blur',cancelSelection);document.removeEventListener('selectionchange',revealSelection); document.removeEventListener('scroll',layout,true); window.removeEventListener('resize',layout); document.removeEventListener('pointerdown', dismissMenu); tableMenu.remove(); caretLayer.remove(); root.remove(); current = null; },
  };
}
import {sampleColor,samplerButton} from './color-sampler.js';
  
