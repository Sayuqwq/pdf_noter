import {dismissOnBackdrop} from './dialog-backdrop.js';
import {installFileDropHover} from './file-drop-hover.js';
import {createRotationDial} from './rotation-dial.js';
import {readingBounds,readingPointer,readingRect,screenRect,readingToSvg} from './view-rotation.js';
import {distributionUI} from './distribution-ui.js';
import { PdfReader, visibleAnchorRect } from './pdf-reader.js';
import {uiText} from './ui-language.js';
import { createAnnotationEditor, renderAnnotationContent, hasAnnotationContent, LEAF_COLORS, LEAF_STYLES } from './annotation-editor.js';
import { createSelectionToolbar } from './selection-toolbar.js';
import { request, RequestError } from './request.js';
import {createMinimap} from './minimap.js';
import { createWorkspace, MIN_VIEW_ZOOM, MAX_VIEW_ZOOM } from './workspace.js';
import { semanticSnapshot } from './document-history.js';
import { choose } from './dialogs.js';
import {createInteractionDiagnostics} from './interaction-diagnostics.js';
import {installObjectNudge} from './object-movement.js';
import {BOARD_SIDE_MARGIN,boardControlLimits,boardDragDelta,boardEnvelope,boardTransform,cardPlacementPage} from './board-geometry.js';
import {resizeOnSheet} from './edge-resize.js';
import {installBoardSelection} from './board-selection.js';
import {alignmentOffsets,BOARD_GAP} from './board-alignment.js';
import {createSnapDrag,installAlignmentShortcut} from './board-snapping.js';
import {adjacentHighlight} from './highlight-order.js';
import {bindAnnotationShortcuts} from './annotation-shortcuts.js';
import { createImageObjects } from './image-objects.js';
import { bindImagePlacement } from './image-placement.js';
import { createRegionControls } from './region-controls.js';
import { initializeVersionHistory } from './version-history.js';
import {createSession, sessionDirty, createDraftStore,documentSnapshot,adoptHumanChanges,importDocumentDraft} from './document-sessions.js';
import {aiStepTouches,emptyAiHistory,stepAiHistory} from './ai-history.js';
import {withVersionSummary} from './ai-versions.js';
import {createAiBatches,receiveAiRequests} from './ai-batches.js';
import {createAiUI,measureAiCardPlacements} from './ai-ui.js';
import {createDocumentShell} from './document-shell.js';
import {createOutlinePanel} from './outline-panel.js';
import {OUTLINE_INSET, outlinePosition, outlineScrollTarget} from './outline-position.js';
import {createContextMenu} from './context-menu.js';
import {createOriginalImageViewer} from './original-image-viewer.js';
import {createImageClipboard} from './image-clipboard.js';
import {createControlClipboard} from './control-clipboard.js';
import {createBookxImport} from './bookx-import.js';
import {normalizeBookxNotes, placeBookxCards} from './bookx-content.js';
import {createNoteNavigation} from './note-navigation.js';
import {readingBodyViewport} from './editor-viewport.js';
import {readingCaret,restoreBodyScroll} from './body-scroll-position.js';
import {createAnnotationFocus} from './annotation-focus.js';
import {createInkTool} from './ink-tool.js';
import {currentAiMembers} from './ai-versions.js';
import {cardDisplayScale,cardZoomLevel,withCardZoom,DEFAULT_CARD_ZOOM,CARD_DISPLAY_VERSION,maxCardLayoutWidth,createCardElement,setCardMetadata,getCardMinimumSize,updateCardOverflow} from './card-dom.js';
import {ConnectorWindow} from './connector-window.js';
import {createCardPreviews} from './card-previews.js';
import {createTabAnnotations,TabAnnotationCache} from './tab-annotations.js';
import {createCardMetadata} from './card-metadata.js';
import {installCardScrollChaining} from './card-scroll.js';
import {autoFitCardHeight, measureCardFit, measureFittedCardHeight} from './card-autofit.js';
import {migrateReadingCardSizes} from './card-layout-migration.js';
import {applyWidthRepairs,createWidthRepair} from './card-width-repair.js';
import {layoutReference} from './layout-reference.js';
import {createPdfSearch} from './pdf-search.js';
import {createNoteSync} from './note-sync.js';
import {createPdfPrinter} from './pdf-print.js';
import {createReadingHistory} from './reading-history.js';
import {createTheme} from './theme.js';
import {createSettings} from './settings.js';
import {createExternalLinks} from './external-links.js';
import {createHighlightControls} from './highlight-controls.js';
import {canRelinkMark,cardPageIndex,annotationIds,hasCardQuote,cardSizeAfterTransfer,standaloneCaption,unlinkHighlight,relinkAnnotations,removeBoardControls} from './annotation-links.js';
import {createAnnotationRelink} from './annotation-relink.js';
import {createShellToolbar} from './shell-toolbar.js';
import {createTranslationPanel} from './translation-panel.js';
import {createOcrPanel} from './ocr-panel.js';
import {createImmersive} from './immersive.js';
import {pickObjectTarget,trackObjectHover,navigateObject} from './object-link-view.js';
import {createObjectTarget,isObjectTarget,recordObjectHop} from './object-targets.js';
import {createPositionLinks} from './position-links.js';
import {positionLinkScroll} from './link-position.js';
import {createExitWorkflow} from './exit-workflow.js';
import {receiveExplorerFiles,pauseWhileOpening} from './explorer-files.js';
import {createPdfOpens} from './pdf-open.js';

const $ = selector => document.querySelector(selector);
installFileDropHover($('#file-drop-hint'));
const SIDECAR_VERSION = 18;
function requireCompatibleService(health) {
  if (health.sidecarVersion !== SIDECAR_VERSION || health.apiVersion !== 14 || health.translationLayoutVersion !== 3 || health.clipboardFilesVersion !== 1 || health.translationTransferVersion !== 1 || health.desktopInputVersion !== 1 || health.interactionDiagnosticsVersion !== 2 ||
      health.cleanGridZoomVersion !== 1 || health.viewCanvasScaleRange?.[0] !== MIN_VIEW_ZOOM || health.viewCanvasScaleRange?.[1] !== MAX_VIEW_ZOOM)
    throw new Error('本地服务版本过旧，请重新运行 start.cmd，使用新版阅读器服务。');
}
const icons = {
  'align-left':'<path d="M4 3v18"/><path d="M7 6h13v3H7zM7 14h8v3H7z"/>',
  'align-right':'<path d="M20 3v18"/><path d="M4 6h13v3H4zM9 14h8v3H9z"/>',
  'align-center':'<path d="M12 2v3m0 5v4m0 4v4M3 6h18v3H3zM7 14h10v3H7z"/>',
  'align-top':'<path d="M3 4h18M6 7h3v13H6zM14 7h3v8h-3z"/>',
  'align-bottom':'<path d="M3 20h18M6 4h3v13H6zM14 9h3v8h-3z"/>',
  'align-gap':'<path d="M3 3h18v4H3zM3 11h18v2H3zM3 17h18v4H3zM12 7v4m0 2v4"/>',
  'align-origins':'<path d="M3 4h18m-15 0v4h10V4M3 11h18m-15 0v5h8v-5M3 18h18m-15 0v3h12v-3"/>',
  menu:'<path d="M4 6h16M4 12h16M4 18h16"/>',
  more:'<circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/>',
  fullscreen:'<path d="M9 3H3v6M15 3h6v6M3 15v6h6M21 15v6h-6"/>',
  book: '<path d="M4 4h7a3 3 0 0 1 3 3v14a4 4 0 0 0-4-2H4zM14 7a3 3 0 0 1 3-3h4v15h-3a4 4 0 0 0-4 2"/>',
  file: '<path d="M6 3h8l4 4v14H6zM14 3v5h4M9 12h6M9 16h6"/>',
  chevron: '<path d="m8 10 4 4 4-4"/>', plus: '<path d="M12 5v14M5 12h14"/>', minus: '<path d="M5 12h14"/>',
  download: '<path d="M12 3v12m-4-4 4 4 4-4M5 16v4h14v-4"/>', upload: '<path d="M12 16V4m-4 4 4-4 4 4M5 16v4h14v-4"/>',
  cursor: '<path d="m6 3 13 9-6 1-3 7z"/>', region: '<rect x="4" y="4" width="16" height="16" rx="1" stroke-dasharray="3 3"/><path d="M8 12h8M12 8v8"/>',
  pen: '<path d="m15 4 5 5-10 10-6 1 1-6zM13 6l5 5M4 20l4-4"/>', image: '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="8" cy="9" r="1.5"/><path d="m4 17 5-5 4 4 3-3 5 5"/>',
  eraser: '<path d="m15 3 6 6-11 11H5l-4-4zM8 9l7 7M10 20h11"/>',
  outline: '<path d="M4 4v16M8 5h12M8 10h8M8 15h12M8 20h8"/>',
  'outline-locate': '<circle cx="12" cy="12" r="6"/><circle cx="12" cy="12" r="2"/><path d="M12 2v4M12 18v4M2 12h4M18 12h4"/>',
  'outline-collapse': '<path d="M4 4h16M4 20h16M8 14l4-4 4 4"/>',
  'outline-expand': '<path d="M4 4h16M4 20h16M8 10l4 4 4-4"/>',
  'outline-pin': '<g transform="rotate(35 12 12)"><path d="M8 3h8M9 3v6l-3 4v1h12v-1l-3-4V3M12 14v7"/></g><path class="outline-pin-slash" d="M3 3l18 18" stroke-width="2.2"/>',
  search: '<circle cx="10" cy="10" r="6.5"/><path d="m15 15 6 6"/>',
  'note-add': '<path d="M4 3h14v10M4 3v18h9M8 7h6M8 11h4M18 14v8M14 18h8"/>',
  'stroke-width': '<path d="M4 5h16M4 11h16"/><path d="M4 18h16" stroke-width="4"/>',
  diameter: '<circle cx="12" cy="12" r="8"/><path d="m6 18 12-12M6 14v4h4M14 6h4v4"/>',
  spread: '<rect x="2" y="5" width="9" height="15" rx="1"/><rect x="13" y="5" width="9" height="15" rx="1"/><path d="M4 2h5M15 2h5"/>',
  cover: '<path d="M3 4h7v16H3z" stroke-dasharray="2 3"/><rect x="13" y="4" width="8" height="16" rx="1"/><path d="M15 8h4"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M2 12h2M20 12h2M5 5l1.5 1.5M17.5 17.5 19 19M5 19l1.5-1.5M17.5 6.5 19 5"/>',
  warm: '<path d="M3 18h18M5 21h14M6 15a6 6 0 0 1 12 0M12 2v3M3 7l2 2M19 9l2-2"/><path d="M8 15h8"/>',
  settings: '<path d="m10 3-.7 2.3-2 .9-2.2-.6-2 3.4 1.6 1.7v2.6L3.1 15l2 3.4 2.2-.6 2 .9.7 2.3h4l.7-2.3 2-.9 2.2.6 2-3.4-1.6-1.7v-2.6L20.9 9l-2-3.4-2.2.6-2-.9L14 3z"/><circle cx="12" cy="12" r="3"/>',
  continuous: '<rect x="6" y="5" width="12" height="14" rx="1"/><path d="M7 2h10M7 22h10"/>', help: '<circle cx="12" cy="12" r="9"/><path d="M9.5 9a2.5 2.5 0 1 1 3.2 2.4c-.7.3-.7 1-.7 1.6M12 16h.01"/>',
  up: '<path d="m7 14 5-5 5 5"/>', down: '<path d="m7 10 5 5 5-5"/>', close: '<path d="m6 6 12 12M6 18 18 6"/>',
  print: '<path d="M7 8V3h10v5M7 17H4V9h16v8h-3"/><path d="M7 14h10v7H7zM16 11h1"/>',
  folder: '<path d="M3 7V5h7l2 3h9l-2 12H3zM3 10h16"/>', note: '<path d="M5 3h14v12l-6 6H5zM13 21v-6h6M8 8h8M8 12h5"/>',
  move: '<path d="M12 3v18M3 12h18m-12-6 3-3 3 3m-6 12 3 3 3-3M6 9l-3 3 3 3m12-6 3 3-3 3"/>',
  'notes-list':'<path d="M20.5 12.5V6a3 3 0 0 0-3-3h-12a3 3 0 0 0-3 3v12a3 3 0 0 0 3 3h8.5l3.4-3.4M6.8 8h.1m3 0h6.3M6.8 12h.1m3 0h5.4M6.8 16h.1m3 0h3.5"/>',
  minimap:'<rect x="2.5" y="3" width="19" height="18" rx="2"/><path d="M13.5 3v18m2.4-14h3.3m-3.3 3h2.1m-2.1 4h3.3m-3.3 3h2.1"/>',
  'minimap-options':'<rect x="3" y="3" width="8" height="18" rx="1.3"/><path d="m14 10 4 4 4-4"/>',
  align: '<path d="M5 3v18M9 5h11v4H9zM9 14h8v4H9z"/>', list: '<path d="M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01"/>',
  copy: '<rect x="8" y="8" width="12" height="13" rx="2"/><path d="M15 8V3H3v13h5"/>', grip: '<path d="M9 5h.01M9 12h.01M9 19h.01M15 5h.01M15 12h.01M15 19h.01" stroke-width="2.8"/>',
  clock: '<circle cx="12" cy="12" r="8"/><path d="M12 7v5l3 2"/>', arrow: '<path d="M5 17 19 3M9 3h10v10"/>', trash: '<path d="M3 6h18M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7M14 10v7"/>'
};
function icon(name) { return `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true">${icons[name] || icons.note}</svg>`; }
document.querySelectorAll('[data-icon]').forEach(el => { el.innerHTML = icon(el.dataset.icon); });
const shellToolbar=createShellToolbar();
let state = createSession(), history = state.history;
const sessions = new Map();
let closedLastTab=false;
let openIntent = 0, composing = false, viewTimer;
const viewQueues = new Map();
const selectionPopover = $('#selection-popover'), autoSelectionPopup = $('#auto-selection-popup');
const hideAnnotationPopup = $('#hide-annotation-popup');
let selectionPositionFrame = 0, selectedRange = null;
let selectionPreferenceWrite = Promise.resolve(), selectionPreferenceChange = 0;
const drafts = createDraftStore(api, showError);
const pdfOpens = createPdfOpens(api);
const shell = createDocumentShell({onReorder:reorderTab,onHome:()=>showLibrary().catch(showError), onActivate:id=>activateTab(id).catch(showError),
  onSave:id=>{
    const session=sessions.get(id);
    if(session && !session.closing && !session.closePending)saveNow(session).catch(showError);
  },
  onClose:id=>closeTab(id).catch(showError), onRelink:doc=>choosePdf(doc.name,doc.id)});
const cards = new Map();
const cardBindings = new WeakMap();
const cardFields = ['type','pageIndex','quote','color','style','textColor','ai','assetId','createdAt','updatedAt','comment','commentHtml','commentSource'];
let geometryFrame = 0, dragState = null, cancelCardGesture = null, resizingCard = null, cardMetadata;
const draggedCardRelease=new WeakSet();
let documentLoad = Promise.resolve();
let tabRequest, visitQueue = Promise.resolve(), recentQueue = Promise.resolve(), recentDocuments = [];
let switchingDocument = false;
let serviceReady = false, pickerActive = false, fullscreenTransition = false, immersive, exitWorkflow;
const syncReadOnly=s=>!!(s.syncLocked||s.syncApplying||s.syncReload||s.syncOpening);
let noteSync;
const pdfPrinter = createPdfPrinter(() => switchingDocument ? null : state.doc, showError);
$('#print-pdf').addEventListener('click', pdfPrinter.print);
// Registered before canvas/editor shortcuts: a native picker blocks this app only.
for(const type of ['pointerdown','pointerup','click','dblclick','contextmenu','wheel','keydown','keyup','paste','drop','dragover'])window.addEventListener(type,event=>{
  if(syncReadOnly(state)&&rejectSyncEdit(event)){event.preventDefault();event.stopImmediatePropagation();return;}
  if(pickerActive||fullscreenTransition){event.preventDefault();event.stopImmediatePropagation();}
  if(exitWorkflow?.busy && (!event.target.closest?.('[data-exit-dialog]') || event.ctrlKey || event.metaKey || event.altKey || event.key==='F11')){event.preventDefault();event.stopImmediatePropagation();}
},{capture:true,passive:false});
const toolShortcuts=new Map([['v','select'],['r','region'],['b','pen'],['i','image'],['e','eraser']]);
function rejectSyncEdit(event){
  const target=event.target,inside=selector=>target.closest?.(selector);
  if(inside('#sync-conflicts,.sync-dialog,#settings-dialog,#sync-incoming'))return false;
  if(inside('#pdf-search-panel')&&!inside('.search-replace-row,.search-replace-toggle'))return false;
  if(['wheel','dragover'].includes(event.type))return false;
  if(['paste','drop'].includes(event.type))return true;
  if(event.type==='contextmenu')return !!inside('#workspace');
  if(event.type==='keydown'||event.type==='keyup'){
    if(inside('input,textarea,[contenteditable=true]')&&!inside('.note-card,#annotation-editor'))return false;
    const key=event.key.toLowerCase();
    if(event.ctrlKey||event.metaKey)return ['s','x','v','z','y','d'].includes(key);
    return key==='delete'||key==='backspace'||(toolShortcuts.has(key)&&toolShortcuts.get(key)!=='select')||
      key.startsWith('arrow')&&(!!state.selected||!!boardSelection?.size);
  }
  if(event.button>0)return false;
  if(inside('[data-tool]:not([data-tool=select]),#ai-undo,#ai-redo,#color-palette,#selection-popover,#draft-import,#menu-import-button,#bookx-import-button,#rename-pdf,#ocr-button,.search-replace-toggle,.search-replace-row,#board-selection-toolbar'))return true;
  if(inside('.note-card,.position-link,.image-object,.highlight-handle,.region-handle,.board-selection-box,#notes-board'))return true;
  return event.type==='dblclick'&&!!inside('#workspace');
}
const originalImageViewer=createOriginalImageViewer($('#original-image-viewer'));
window.addEventListener('keydown',event=>{
  if(!event.ctrlKey||event.metaKey||event.altKey||event.isComposing||composing||event.keyCode===229)return;
  const key=event.key.toLowerCase(), surrogate=/^f(1[3-9]|2[0-4])$/.test(key)?Number(key.slice(1)):0;
  const digit=surrogate>=13&&surrogate<=21?surrogate-12:/^[1-9]$/.test(key)?Number(key):0;
  const close=(key==='w'||key==='f4'||surrogate===22)&&!event.shiftKey;
  const copy=event.shiftKey&&(key==='s'||surrogate===22);
  const open=(key==='o'||surrogate===23)&&!event.shiftKey;
  const print=(key==='p'||key==='f9')&&!event.shiftKey;
  const cycle=key==='tab'||surrogate===24;
  if(!(close||copy||open||print||cycle||digit&&!event.shiftKey))return;
  event.preventDefault();event.stopImmediatePropagation();
  if(event.repeat||document.querySelector('dialog[open]')||changingFile)return;
  if(close){if(state.doc)closeTab(state.doc.id).catch(showError);return;}
  if(copy){changeDocumentFile('save-copy').catch(showError);return;}
  if(open){choosePdf();return;}
  if(print){pdfPrinter.print();return;}
  const ids=[...sessions.keys()],i=ids.indexOf(state.doc?.id);
  const next=cycle?ids[i<0?(event.shiftKey?ids.length-1:0):(i+(event.shiftKey?-1:1)+ids.length)%ids.length]:
    digit===9?ids.at(-1):ids[digit-1];
  if(next)activateTab(next).catch(showError);
},true);
window.addEventListener('keydown',event=>{
  if(event.key==='Escape'&&!event.isComposing&&!composing&&event.keyCode!==229&&pdfSearch?.visible){
    event.preventDefault();event.stopImmediatePropagation();pdfSearch.close();
  }else if(event.key==='Escape'&&!event.isComposing&&!composing&&$('#mouse-options-panel').matches(':popover-open')){
    event.preventDefault();event.stopImmediatePropagation();$('#mouse-options-panel').hidePopover();
  }
},true);
let reader, workspace, images, regions, outline, minimap, imageClipboard, noteNavigation, annotationFocus, inkTool, pdfSearch, readingHistory, highlightControls, annotationRelink, positionLinks;
let aiUI,aiBatches,aiReceiver;
let readingAreaResizing = false;
const diagnostics=createInteractionDiagnostics(()=>({d:state.doc?.id.slice(0,12),p:state.doc?(reader?.currentPage||0)+1:0,z:Math.round((workspace?.canvasScale||1)*100),n:state.notes.length}));
let pageJumpHint=null,finishNudge=()=>{},resetAnnotationKeys=()=>{},boardSelection;
let outlinePositionFrame = 0, outlineTargetSelection = null;
const theme=createTheme({select:$('#theme-select'),onChange:value=>{
  if(state.doc){cardPreviews.reset();cardPreviews.plan(true);}
  if(serviceReady)api('/api/preferences',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({theme:value})}).catch(showError);
}});
workspace = createWorkspace($('#workspace'), {panDiagnostics:diagnostics.pan,onCameraView:view=>{
  regions?.syncHandleSize();
  minimap?.view.camera(view);
},onReadingGesture:type=>{
  if(type==='wheel'||type==='pan-start')cardPreviews.motion();
  if(type==='pan-start'){pageJumpHint=null;reader.fastPan=workspace.canvasScale>=2;}
  if(type==='pan-end'&&reader?.fastPan){reader.fastPan=false;reader.schedule();}
  readingHistory?.interaction(type);
},onChange: ({kind,gesture} = {}) => {
  if(kind==='canvas'&&gesture){
    syncCanvasZoomControl();scheduleSelectionPosition();reader?.schedule();return;
  }
  finishNudge();pageJumpHint=null;
  cardMetadata?.close();
  minimap?.view.schedule();
  scheduleSelectionPosition();
  if(workspace?.cameraActive||readingAreaResizing)return;
  // Stop resource work on input, before the next transform/layout frame.
  if(kind==='zoom-start'){cardPreviews.motion();reader?.setInteractiveZoom(true);return;}
  inkTool?.reset();
  readingHistory?.layoutChanged();
  noteNavigation?.cancel();
  reader?.setInteractiveZoom(!!gesture);
  reader?.schedule();
  if(kind==='canvas'||kind==='display'||reader) scheduleViewportGeometry();
  else scheduleGeometry();
  scheduleViewSave();
  scheduleOutlinePosition();
  syncCanvasZoomControl();
}});
function syncCanvasZoomControl() {
  const select = $('#zoom-select');
  if (workspace?.canvasScale) {
    const range=workspace.gridMetrics;
    const key=range?`${range.min},${range.max}`:'';
    if((select.dataset.gridRange||'')!==key){
      select.dataset.gridRange=key;
      select.querySelectorAll('[data-grid-limit]').forEach(item=>item.remove());
      const presets=Array.from(select.options).filter(option=>Number(option.value)>0);
      for(const option of presets)option.hidden=option.disabled=!!range&&(Number(option.value)<range.min-1e-8||Number(option.value)>range.max+1e-8);
      if(range)for(const limit of [range.min,range.max]){
        if(presets.some(option=>Math.abs(Number(option.value)-limit)<1e-8))continue;
        const option=new Option(`画布 ${+(limit*100).toFixed(1)}%`,String(limit));
        option.dataset.gridLimit='';
        select.insertBefore(option,presets.find(p=>Number(p.value)>limit)||select.querySelector('[value=custom]'));
      }
    }
    let custom = select.querySelector('option[value="custom"]');
    if (!custom) { custom = document.createElement('option'); custom.value = 'custom'; select.append(custom); }
    const label=`画布 ${Math.round(workspace.canvasScale * 100)}%`;
    if(custom.textContent!==label)custom.textContent=label;
    if (select.value!=='custom' && Number(select.value) !== workspace.canvasScale && !(select.value === 'fit' && workspace.canvasScale === workspace.fitZoom)) select.value = 'custom';
  }
}
cardMetadata=createCardMetadata(workspace);
installCardScrollChaining(workspace.viewport,()=>workspace.ratio());
workspace.notesLayer.append($('#connectors'), $('#selected-connector'));
noteNavigation=createNoteNavigation(workspace,{
  prepare:()=>{if(reader&&reader.fitScale()!==reader.scale){reader.applyScale(reader.fitScale());layoutCards();}},
  moving:active=>{if(active)pageJumpHint=null;reader?.setInteractiveZoom(active);if(active)minimap?.view.suspend();else {minimap?.view.schedule();scheduleOutlinePosition();}},
  refresh:()=>reader?.schedule(),
});
reader = new PdfReader($('#reader'), {
  workspace,
  scrollContainer: workspace.viewport,
  scrollScale: workspace.ratio,
  contentScale: () => workspace.ratio() * workspace.canvasScale,
  canvasScale: () => workspace.canvasScale,
  cameraActive:()=>workspace.cameraActive,
  windowResizing:()=>readingAreaResizing,
  cameraLayoutChange:()=>workspace.cameraLayoutChange,
  onSelection: showSelection,
  onSelectionCleared: () => { if (state.selection) dismissTextSelection(false); },
  hasTextSelection: index => state.selection?.pageIndex === index || highlightControls?.editingPageIndex === index,
  onPageChange: index => { state.currentAiPage=index+1; if(document.activeElement!==$('#page-number'))$('#page-number').value = index + 1; scheduleOutlinePosition(); updateDocumentInfo(); },
  onGeometry: readerGeometryChanged,
  onLayout: height => {workspace.documentHeight(height);minimap?.view.schedule();},
  onMinimapNotes:pages=>minimap?.view.changeNotes(pages),onMinimapRendition:()=>minimap?.view.changeRendition(),
  onAnnotationSelect: id => selectNote(id,false,null,'source'),
  onSearchResultSelect: index => pdfSearch?.selectFromPage(index),
  canFollowPdfLink,
  onReleasePdfLinkPoint: () => highlightControls?.releaseClickPoint(),
  externalLinksEnabled: () => externalLinks.enabled,
  onPdfLink: (item, fromHighlight, fromTranslation) => {
    if (!item.url) return navigatePdfDestination(item, false, fromTranslation);
    if (!fromHighlight || clearForPanelNavigation()) externalLinks.open(item.url);
  },
  onAnnotationOverlap:(ids,point)=>highlightControls.showPicker(ids,point),
  onCreateAnnotation: createFromReader,
  getInkOnly:()=>!state.penCreateNote,
  beforeGesture:()=>!switchingDocument&&clearSelection(),
  onError: showError,
});
const tabCache=new TabAnnotationCache();
let mountSizing=null;
const tabAnnotations=createTabAnnotations({reader,workspace,active:()=>state,layout:layoutObjects,
  prepare(note){
    if(cards.has(note.id))return;
    const card=createCard(note,true);
    // All lanes have the same width. Use the previous batch's metrics before
    // the first layout read, so the new text isn't typeset at full-page width.
    if(card&&note.cardSize&&mountSizing?.revision===reader.layoutRevision)
      applyCardSize(note,card,mountSizing.width,true,mountSizing.minimum);
  },
  busy:()=>switchingDocument||readingAreaResizing||workspace.cameraActive||reader.interactiveZoom});
const translations=createTranslationPanel({getSession:()=>state,api,uiScale:()=>workspace.uiScale,notify:toast,
  updateRevision(session,selection) {
    if(sessions.get(session.doc.id)!==session || session.closing)return;
    reader.tabPreviews.forget(session.doc.id,p=>p.revision && p.revision!==selection.revision);
    if(selection.mode==='off')delete session.viewState.translation;
    else session.viewState.translation=selection;
    if(session===state && reader.document?.id===session.doc.id){
      if(reader.translationView.mode===selection.mode)reader.updateTranslationRevision(selection.revision);
      else {
        reader.setTranslationView(selection);
        syncReadingModeControls();layoutCards();captureView();
      }
    }
    persistView(session).catch(()=>{});
  },
  applyView(session,selection) {
    if(session!==state || !reader.document)return;
    const previous=reader.translationView;
    if(previous.mode===selection.mode && previous.revision===selection.revision)return;
    noteNavigation.cancel();readingHistory.flush();workspace.cancelPan();workspace.cancelZoom();
    dismissTextSelection();highlightControls.cancel();highlightControls.hidePicker();
    session.viewState ||= captureView() || {};
    reader.setTranslationView(selection);
    if(selection.mode==='off')delete session.viewState.translation;
    else session.viewState.translation={...selection,...(selection.mode==='side'?{sideColumnRatio:reader.sideColumnRatio}:{})};
    syncReadingModeControls();layoutCards();captureView();scheduleViewSave();
  }});
function canSwitchOcr(s) {
  if(sessions.get(s.doc.id)!==s || s.closing || s.closePending || s.saving || s.pendingUploads.size || s.saveUncertain || exitWorkflow?.busy || switchingDocument)return false;
  return s!==state || !(composing || state.editor || pickerActive || reader.gesture || dragState || cancelCardGesture || positionLinks?.editingId || regions?.editingId || highlightControls?.editingId || noteNavigation.active || workspace.cameraActive || readingAreaResizing);
}
const ocr=createOcrPanel({current:()=>state,api,pick,notify:toast,choose,canSwitch:canSwitchOcr,reload:s=>enqueueNavigation(async()=>{
  if(!canSwitchOcr(s))return false;
  const doc=await api('/api/documents/'+s.doc.id);
  if(!canSwitchOcr(s))return false;
  const active=s===state,view=active?structuredClone(captureView()):s.viewState;
  if(active){readingHistory.flush();releaseView();}
  tabCache.forget(s);reader.tabPreviews.forget(s.doc.id);
  if(doc.revision!==s.doc.revision){
    reconcileSavedRevision(s,doc);
    retainDraft(s).catch(showError);
  }
  s.doc={...s.doc,pages:doc.pages};s.search=null;
  aiBatches.retire(s);s.handle=crypto.randomUUID();s.editGeneration++;
  if(active){
    switchingDocument=true;
    try{
      await mountSessionView(s,view);renderCards();readingHistory.activate();pdfSearch.activate();scheduleOutlinePosition();scheduleGeometry();
    }finally{switchingDocument=false;}
  }
  refreshSaveStatus();return true;
})});
readingHistory=createReadingHistory({workspace,reader,getSession:()=>state,isBlocked:()=>!state.doc||switchingDocument||pickerActive||readingAreaResizing,
  canRestore:view=>reader.translationView.mode!=='side'||view.readingMode!=='double',
  beforeNavigate:()=>state.editor||state.selected?workspace.preserveScroll(clearSelection):clearSelection(),
  navigate:(target,options)=>{
    outlineTargetSelection=null;
    const view=options.view;
    if((view.rotation??0)!==workspace.rotation){
      workspace.rotateView(view.rotation??0);state.rotation=workspace.rotation;rotationDial.show(workspace.rotation);
      reader.refresh();minimap.layout();
    }
    const previous={readingMode:reader.readingMode,coverSingle:reader.coverSingle,
      cleanReading:reader.cleanReading,cleanColumns:state.viewState?.cleanColumns,cleanTight:state.viewState?.cleanTight,cleanReturnView:state.viewState?.cleanReturnView};
    if(view.readingMode!==previous.readingMode||view.coverSingle!==previous.coverSingle||
       view.cleanReading!==previous.cleanReading||view.cleanReading&&(view.cleanColumns!==previous.cleanColumns||!!view.cleanTight!==!!previous.cleanTight)){
      const index=cameraAnchorPage();
      view.layout={anchor:()=>reader.getPageClientRect(index),
        prepare:()=>applyReadingLayout(view),
        rollback:()=>applyReadingLayout(previous)};
    }
    try{return noteNavigation.start(target,{...options,done:()=>{
      if(reader.cleanGrid){reader.currentPage=view.pageIndex;reader.callbacks.onPageChange?.(view.pageIndex);}
      options.done();scheduleViewSave();
    }});}
    catch(error){showError(error);}
  }});
const rotationDial=createRotationDial($('#rotation-dial'),$('#reset-rotation'),{
  begin(){
    if(!state.doc||switchingDocument||composing||readingAreaResizing)return false;
    noteNavigation.complete();workspace.cancelPan();workspace.finishZoom();readingHistory.record();
    return true;
  },
  change(q){
    if(q===workspace.rotation)return;
    workspace.rotateView(q);state.rotation=q;rotationDial.show(q);
    reader.refresh();scheduleViewportGeometry();scheduleSelectionPosition();minimap.layout();
  },
  end(){if(state.doc&&!switchingDocument){readingHistory.record();scheduleViewSave();}}
});
pdfSearch=createPdfSearch({workspace:$('#workspace'),reader,getSession:()=>state,api,isBlocked:()=>switchingDocument||pickerActive,
  icon,replaceNotes:replaceSearchNotes,
  objectNode:hit=>hit.target.part==='link'?positionLinks.node(hit.noteId):cards.get(hit.noteId),
  onNavigate:navigateSearch});
let outlineWidthWrite=Promise.resolve();
outline=createOutlinePanel({
  onNavigate:navigateOutline,
  beginPinnedResize:()=>{
    if(!state.doc||switchingDocument)return;
    noteNavigation.cancel();readingHistory.flush();
    workspace.cancelPan();workspace.cancelZoom();
    const snapshot=beginReadingAreaResize();
    return ()=>finishReadingAreaResize(snapshot);
  },
  onWidthChange:outlineWidth=>{
    if(serviceReady)outlineWidthWrite=outlineWidthWrite.then(()=>api('/api/preferences',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({outlineWidth})})).catch(showError);
  },
  onLayoutChange:change=>{
    const snapshot=state.doc && !switchingDocument ? beginReadingAreaResize() : null;
    try{change();minimap?.layout();workspace.layout(false);}
    finally{if(snapshot)finishReadingAreaResize(snapshot);}
  },
  onExpandedChange:ids=>{if(state.doc){state.viewState={...state.viewState,outlineExpanded:ids};scheduleViewSave();}},
  onPinnedChange:pinned=>{if(serviceReady)api('/api/preferences',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({outlinePinned:pinned})}).catch(showError);}
});
minimap=createMinimap({reader,workspace,history:readingHistory,
  blocked:()=>!state.doc||switchingDocument||pickerActive||fullscreenTransition||exitWorkflow?.busy||noteNavigation.active,
  save:pref=>{state.viewState={...state.viewState,minimap:pref};scheduleViewSave();},
  changeLayout(apply){
    readingHistory.flush();workspace.cancelPan();workspace.cancelZoom();
    const snapshot=beginReadingAreaResize();
    try{apply();}finally{finishReadingAreaResize(snapshot);}
  },
  navigate(top){
    if(!workspace.preserveScroll(clearSelection))return;
    const session=state;
    readingHistory.record();outlineTargetSelection=null;
    noteNavigation.start({left:workspace.viewport.scrollLeft,top},{valid:()=>state===session&&!switchingDocument,
      done:()=>{readingHistory.record();scheduleOutlinePosition();scheduleViewSave();}});
  }
});
aiUI=createAiUI({workspace,reader,getSession:()=>state,onUndo:()=>aiStep('undo'),onRedo:()=>aiStep('redo'),onHide:hideAiScope});
const aiViewportWidth=s=>workspace.measureViewportWidth({pinned:outline.pinned,view:s.viewState||{}});
aiBatches=createAiBatches({sessions,active:()=>state,blocked:s=>syncReadOnly(s)||s.closing||exitWorkflow?.busy||s.conflict||s.saveUncertain,
  historyBlocked:s=>syncReadOnly(s)||s.closing||s.closePending||s.ocrHandoff||exitWorkflow?.busy||s===state&&(composing||switchingDocument),
  editingIds:s=>new Set([s.editSession?.id,...(s===state?[positionLinks?.editingId,dragState?.id,cancelCardGesture&&s.selected,regions?.editingId,highlightControls?.editingId,...(boardSelection?.movingIds||[])]:[])].filter(Boolean)),
  boardMetrics:s=>{
    const viewportWidth=aiViewportWidth(s);
    if(s!==state||switchingDocument||reader.cleanReading||!cards.size)return {viewportWidth};
    const minimum=getCardMinimumSize(cards.values().next().value);
    return {viewportWidth,minimum,liveSize:note=>{
      const card=cards.get(note.id);
      return card?.offsetWidth?referenceCardSize(card,note):null;
    }};
  },
  measure:async(s,note,widthPercent,fit,link)=>(await measureAiCardPlacements(s.doc,[note],aiViewportWidth(s),s.viewState||{},{widthPercent,fit,link,outline:s.outline||[]}))[0],
  validate:(s,result)=>api(`/api/documents/${s.doc.id}/draft/validate`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({annotations:result.notes,aiHistory:result.aiHistory,version:SIDECAR_VERSION})}),
  install:installAiChanges,onRange:s=>{if(s===state)refreshAiUI();},
  onDone:(s,r)=>{diagnostics.action('batch','pdf',0,{d:s.doc.id.slice(0,12),p:r.scope.start.pageIndex+1,n:s.notes.length});toast(`AI 已完成《${s.doc.name}》 · ${r.scope.label} · 修改 ${r.applied.length} 项${r.conflicts.length?' · 原位副本 '+r.conflicts.length:''}${r.skipped.length?' · 跳过 '+r.skipped.length:''}`)}});
const controlClipboard=createControlClipboard({workspace,reader,getSession:()=>state,group:()=>boardSelection,
  nodeFor:(id,part)=>part==='card'?cards.get(id):part==='image'?images.node(id):positionLinks.node(id),
  canEdit:()=>!!state.doc&&!state.editor&&!reader.cleanReading&&!switchingDocument&&!pickerActive&&!noteNavigation.active&&
    !positionLinks.active&&!annotationRelink.active&&!boardSelection?.busy&&!document.querySelector('dialog[open]'),
  copyImage:(id,extraFormats,writeClipboard)=>imageClipboard.copy(id,{extraFormats,writeClipboard}),toast,
  commit(copies){
    if(!clearSelection())return;
    state.notes.push(...copies);
    for(const note of copies)createCard(note);
    reader.setAnnotations(state.notes,new Set(copies.map(n=>n.pageIndex)));
    mutate();layoutObjects(copies);
    const node=note=>note.type==='link'?positionLinks.node(note.id):note.type==='image'?images.node(note.id):cards.get(note.id);
    if(copies.length===1)selectNote(copies[0].id,false);
    else boardSelection.selectNodes(copies.map(node).filter(Boolean));
  }});
const contextMenu=createContextMenu({workspace,getSession:()=>state,controlClipboard,getSelectedImage:()=>state.notes.find(n=>n.id===state.selected&&n.type==='image'),clipboard:()=>imageClipboard,isBlocked:()=>pickerActive||switchingDocument,onError:showError,addTabCommands,onRemoveRecent:removeRecent,standaloneAt,onStandalone:createStandalone,onAdoptAi:adoptAiNote,positionLinks:()=>positionLinks,aiScopeAt:(x,y)=>aiUI.scopeAt(x,y),onHideAiScope:hideAiScope,isTranslationTarget:node=>reader.isTranslationTarget(node),
  onRelink:startRelink,onDetach:detachHighlight,onViewImage:originalImageViewer.open,
  onDetail:(session,id)=>noteSync.detail(session,id),
  sourceAt(target,event){
    const page=target.closest('.pdf-page');if(!page)return;
    const r=readingBounds(page);
    const hits=reader.sourceHits(Number(page.dataset.pageIndex),(readingPointer(event).clientX-r.left)/r.width,(readingPointer(event).clientY-r.top)/r.height,r.width);
    const selected=hits.length===1?hits[0]:hits.find(n=>n.id===state.selected);
    // Only read-only details can fall back to the topmost overlapping mark.
    return {id:selected?.id,detailId:(selected||hits[0])?.id};
  }});

function refreshAiUI(){
  if(!aiBatches)return;
  const h=state.aiHistory;
  aiUI.refresh({scopes:state.doc&&!reader.cleanReading?aiBatches.scopes(state):[],hiddenIds:state.viewState?.hiddenAiScopes||[],
    canUndo:!!state.doc&&h.cursor>0,canRedo:!!state.doc&&h.cursor<h.batches.length});
}
function hideAiScope(id){
  if(!state.doc)return;
  captureView();state.viewState.hiddenAiScopes=[...new Set([...(state.viewState.hiddenAiScopes||[]),id])].slice(-240);
  refreshAiUI();persistView().catch(showError);
}
function aiStep(direction){
  if(!state.doc||composing||switchingDocument||state.closePending||state.closing||state.ocrHandoff||exitWorkflow?.busy)return;
  const h=state.aiHistory,b=h.batches[direction==='undo'?h.cursor-1:h.cursor];
  if(!b)return;
  if(state.editSession && aiStepTouches(h,direction,state.editSession.id)){
    if(!closeEditor())return;
    const current=state.aiHistory;
    if(current.batches[direction==='undo'?current.cursor-1:current.cursor]?.id!==b.id)return;
  }
  installAiChanges(state,stepAiHistory(state.notes,state.aiHistory,direction));
}
function installAiChanges(s,result){
  if(syncReadOnly(s))throw new Error('请先完成笔记同步冲突处理。');
  const old=s.notes;
  if(result.notes===old&&result.aiHistory===s.aiHistory)return;
  s.history.acceptExternal(old,result.notes,result.maskedChanges);
  s.aiHistory=result.aiHistory;s.notes=result.notes;
  if(s===state){
    const active=new Map(result.notes.map(n=>[n.id,n])),changed=[],pages=new Set();
    const needsMark=n=>n.type==='region'||n.type==='highlight'||n.type==='ink'||(n.type==='image'&&n.surface!=='notes');
    for(const note of old)if(active.get(note.id)!==note){
      if(needsMark(note))pages.add(note.pageIndex);
      removeCard(note.id);
    }
    const previous=new Set(old);
    for(const note of result.notes)if(!previous.has(note)){
      if(needsMark(note))pages.add(note.pageIndex);
      if(note.type!=='link'&&hasAnnotationContent(note))changed.push(note);
    }
    if(s.selected&&!active.has(s.selected))s.selected=null;
    reader.annotations=s.notes;minimap?.view.changeNotes(pages);positionLinks.render();
    if(old.some(n=>n.type==='image'&&active.get(n.id)!==n)||result.notes.some(n=>n.type==='image'&&!previous.has(n)))images.render();
    updateCounts();
    const byDistance=(a,b)=>Math.abs(a-reader.currentPage)-Math.abs(b-reader.currentPage);
    const marks=[...pages].sort(byDistance);
    changed.sort((a,b)=>byDistance(cardPageIndex(a),cardPageIndex(b)));
    let markIndex=0,cardIndex=0;
    const documentView=reader.document;
    function paint(){
      if(s!==state||reader.document!==documentView)return;
      const start=performance.now();
      while(markIndex<marks.length||cardIndex<changed.length){
        if(markIndex<marks.length)reader.renderAnnotations(marks[markIndex++]);
        if(cardIndex<changed.length){
          const note=changed[cardIndex++];
          if(!cards.has(note.id)&&s.notes.includes(note)){
            const card=createCard(note);
            if(card){
              const page=reader.getPageClientRect(cardPageIndex(note)),board=readingBounds($('#notes-board'));
              card.style.left=cardLeft(note,cardWidth(card))+'px';
              card.style.top=((page.top-board.top)/cardScale()+(note.position?.y??0)*reader.getPageScale(cardPageIndex(note)))+'px';
            }
          }
        }
        if(performance.now()-start>7){requestAnimationFrame(paint);return;}
      }
      scheduleGeometry();
    }
    requestAnimationFrame(paint);
  }
  const dirty=sessionDirty(s);
  retainDraft(s,dirty).catch(showError);refreshSaveStatus(s===state?dirty:undefined);
}
const dragAxis=createSnapDrag(workspace,reader,()=>state.notes);
images = createImageObjects({workspace, reader, dragAxis, board:$('#notes-board'), getDocument:()=>state.doc, getNotes:()=>state.notes,tabAnnotations,
  beforeGesture:closeEditor, onSelect:selectNote,
  onPending:(doc,pending)=>{const session=sessions.get(doc.id);if(session?.doc===doc){session.pendingUploads.add(pending);pending.finally(()=>session.pendingUploads.delete(pending));}},
  onPreview:previewObject,onCommit:(note,oldPage)=>{if(oldPage!==note.pageIndex&&hasAnnotationContent(note)&&note.cardPageIndex==null)note.cardPageIndex=oldPage;note.updatedAt=new Date().toISOString();mutate();reader.setAnnotations(state.notes,new Set([oldPage,note.pageIndex]));queueObjectLayout(note);},
  onInsert:(input,doc)=>{
    const session=sessions.get(doc.id);if(!session || session.doc!==doc)return;
    if(session===state){addNote(input,false);return;}
    const now=new Date().toISOString();
    session.notes.push({id:crypto.randomUUID(),commentHtml:'',commentSource:'',style:'light',color:session.color,createdAt:now,updatedAt:now,...input});
    session.history.commit(session.notes);retainDraft(session);refreshSaveStatus();
  }, onError:showError});
let imageRequest=null;
function chooseImage(target){
  const prepared=images.prepareInsertion(target);
  imageRequest={session:state,prepared};
  const input=$('#image-input');input.value='';input.click();
}
const refreshImageCursor=bindImagePlacement({
  viewport:workspace.viewport,sheet:workspace.sheet,
  activeSession:()=>state.doc&&state.tool==='image'&&!switchingDocument&&!workspace.cameraActive&&!positionLinks?.active&&!annotationRelink?.active?state:null,
  targetAt:event=>{
    const point=images.insertionTarget(event);
    return point?.surface==='pdf'&&reader.isTranslatedPage(point.pageIndex)?null:point;
  },
  choose:target=>chooseImage(target),onError:showError
});
function readExplorerClipboard(){
    if(window.pdfNoterLinux)return window.pdfNoterLinux.clipboardImages();
    const token=window.__pdfNoterOpenFilesToken;
    return token ? api('/api/window/clipboard-images?preview=browser',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({token})}) : null;
}
function trackImageUpload(session,pending){
  session.pendingUploads.add(pending);
  const finished=()=>session.pendingUploads.delete(pending);
  pending.then(finished,finished);
}
imageClipboard=createImageClipboard({images,getSession:()=>state,isAlive:session=>sessions.get(session.doc?.id)===session,completeEdit:closeEditor,
  readExplorerFiles:readExplorerClipboard, onPending:trackImageUpload,
  captureCard:note=>{
    const card=cards.get(note.id);if(!card)return null;
    const lane=cardLane(note),board=readingBounds($('#notes-board')),page=reader.getPageClientRect(cardPageIndex(note));
    return {pageIndex:cardPageIndex(note),position:{x:(card.offsetLeft-lane.x)/cardModeScale(),y:(card.offsetTop-(page.top-board.top)/cardScale())/reader.getPageScale(cardPageIndex(note))},
      cardSize:{...referenceCardSize(card,note),autoHeight:note.cardSize?.autoHeight??true,layoutVersion:3}};
  },
  onCut:(session,note,withCaption,cardSnapshot)=>{
    if(!withCaption&&hasAnnotationContent(note)){
      const text=standaloneCaption(note,{pageIndex:cardPageIndex(note),
        position:note.position||cardSnapshot?.position||{x:30,y:(note.rects[0][1]||.1)*session.doc.pages[cardPageIndex(note)].height},
        cardSize:note.cardSize?.autoHeight===false?note.cardSize:(cardSnapshot?.cardSize||note.cardSize)?{...(cardSnapshot?.cardSize||note.cardSize),autoHeight:false}:undefined});
      if(note.cardOrigin?.quote===undefined)text.quote='';
      session.notes[session.notes.indexOf(note)]=text;
    }else session.notes=session.notes.filter(item=>item!==note);
    session.selected=null;session.history.commit(session.notes);retainDraft(session);
    if(session===state){renderCards();reader.setAnnotations(session.notes);images.select(null);updateCounts();scheduleGeometry();}
    refreshSaveStatus();
  }});
function highlightAppearance() {
  return state.viewState?.highlightDefaults || {style:'light',color:settings.defaultColor};
}
function syncToolColor() {
  const color=state.tool==='select' ? highlightAppearance().color : state.color;
  reader.setColor(color);
  for(const swatch of document.querySelectorAll('#color-palette .swatch')) {
    swatch.classList.toggle('selected',swatch.dataset.color===color);
  }
}
function rememberHighlight(appearance) {
  if(!state.doc || switchingDocument)return;
  const old=state.viewState?.highlightDefaults;
  if(old?.style===appearance.style && old.color===appearance.color)return;
  const view=captureView();
  if(!view)return;
  view.highlightDefaults={style:appearance.style,color:appearance.color};
  syncToolColor();
  if(!selectionPopover.hidden)selectionToolbar.setAppearance(appearance);
  persistView(state);
}
const selectionToolbar = createSelectionToolbar(selectionPopover, {
  onStyle:appearance=>{if(state.selection)rememberHighlight(appearance);},
  onCreate: (appearance, edit) => {
    const selection = state.selection;
    if(!selection)return;
    rememberHighlight(appearance);
    dismissTextSelection();
    addNote({...selection, ...appearance, type:'highlight'}, edit);
  },
  onCopy: () => navigator.clipboard.writeText(state.selection?.quote || '').then(() => toast('文字已复制')).catch(showError),
});
regions = createRegionControls({workspace, reader, dragAxis, getNotes:()=>state.notes, getSelected:()=>state.selected,
  beforeGesture:()=>{const ok=closeEditor();if(ok&&state.selected)selectNote(state.selected,false,null,'source');return ok;},
  onPreview:note=>{reader.previewRegion(note);previewObject(note);},
  onCancel:note=>{reader.previewRegion(note);previewObject(note);},
  onCommit:note=>{note.updatedAt=new Date().toISOString();mutate();reader.setAnnotations(state.notes,[note.pageIndex],note);queueObjectLayout(note);}});
annotationFocus=createAnnotationFocus({workspace,getNote:()=>{if(!state.selected)return null;const n=state.notes.find(note=>note.id===state.selected);return linkedSource(n)||n;},isDirect:()=>state.selectedPart==='source'||state.selectedPart==='image',hidePopup:()=>hideAnnotationPopup.checked,getRects:note=>reader.isTranslatedPage(note.pageIndex)&&note.surface!=='notes'?[]:sourceRects(note),isEditing:()=>!!state.editor||!!highlightControls?.dragging||!!annotationRelink?.active,isTextSelection:()=>!!state.selection||!getSelection()?.isCollapsed,
  highlightClickPoint:reader.pdfLinks.highlightClickPoint,
  canLocate:note=>!!note.positionLinkId||cards.has(note.id),onLocate:note=>navigateToNote(note,{cardOnly:true}),
  onEdit:id=>selectNote(id,true),onAppearance:(note,appearance)=>workspace.preserveScroll(()=>updateContent(
    note.type==='highlight'?{...note,...appearance}:{...note,color:appearance.color},{setStrokeColor:note.type==='ink'})),
  onDelete:deleteNote,onDetach:detachHighlight,onRelink:startRelink,
  onCopy:note=>navigator.clipboard.writeText(note.quote||note.comment||'').then(()=>toast('文字已复制')).catch(showError)});
inkTool=createInkTool({reader,workspace,getSession:()=>state,beforeGesture:()=>!switchingDocument&&clearSelection(),onCommit:commitInkErasure,onError:showError});
highlightControls=createHighlightControls({workspace,reader,getSession:()=>state,getNote:id=>state.notes.find(note=>note.id===(id||state.selected)),
  isEditing:()=>!!state.editor||switchingDocument||pickerActive||state.tool!=='select'||!!annotationRelink?.active,
  onSelect:selectNote,onClear:clearSelection,onError:showError,
  onPreview:(id,patch,session)=>{
    if(session!==state)return;
    const note=state.notes.find(note=>note.id===id);if(note)reader.renderAnnotations(note.pageIndex,patch?{...note,...patch}:note);
    annotationFocus.hideToolbar();if(note)previewObject(note);
  },
  onCommit:(id,patch,expectedRects,session)=>{
    if(session!==state||switchingDocument)return false;
    const note=state.notes.find(note=>note.id===id);
    if(!note||note.type!=='highlight'||JSON.stringify(note.rects)!==JSON.stringify(expectedRects)){
      reader.setAnnotations(state.notes);return false;
    }
    Object.assign(note,{rects:patch.rects,quote:patch.quote,updatedAt:new Date().toISOString()});
    reader.setAnnotations(state.notes,[note.pageIndex],note);updateCard(note);mutate();queueObjectLayout(note);return true;
  }});

annotationRelink=createAnnotationRelink({workspace,getSession:()=>state,onCommit:commitRelink,
  onCancel:()=>{annotationFocus.render();highlightControls.render();}});
positionLinks=createPositionLinks({workspace,reader,dragAxis,board:$('#notes-board'),getSession:()=>state,tabAnnotations,
  isBlocked:()=>switchingDocument||pickerActive||fullscreenTransition||!state.doc,
  completeEdit:closeEditor,clearSelection,onSelect:selectNote,onDelete:id=>deleteControls([{id,part:'link'}]),
  onCommit:note=>{reader.annotations=state.notes;mutate();if(note)queueObjectLayout(note);else scheduleGeometry();},
  pickObject:(event,choose,excludedId)=>pickObjectTarget(event,{reader,notes:state.notes,showPicker:highlightControls.showPicker},choose,excludedId),
  trackObject:excludedId=>trackObjectHover({viewport:workspace.viewport,reader,getNotes:()=>state.notes,rectsFor:sourceRects,excludedId}),
  hidePicker:highlightControls.hidePicker,
  placementPage(note,part){
    if(part==='card'||part==='link')return cardPlacementPage(reader,note);
    const index=note.pageIndex;
    if(part==='source'||(part==='image'&&note.surface!=='notes'))return index;
    const page=reader.getPageClientRect(index),data=state.doc?.pages[index];if(!page||!data)return index;
    const dy=part==='image'?(note.rects?.[0]?.[1]||0)*page.height:(note.position?.y||0)*page.height/data.height;
    return reader.notesPageAt(page.top+dy,index)??index;
  },
  onPreview:previewObject,onNavigate:navigatePositionLink,onReturn:returnToPositionLink,captureView:()=>readingHistory.capture(),getJumpPage:()=>pageJumpHint?.session===state&&pageJumpHint.view===outlineViewKey()?pageJumpHint.index:null,onError:showError,toast});
function startRelink(id) {
  if(switchingDocument||pickerActive||composing||!state.doc||!closeEditor())return;
  const note=state.notes.find(item=>item.id===id);if(!canRelinkMark(note))return;
  positionLinks?.cancel();
  noteNavigation.cancel();highlightControls.cancel();highlightControls.hidePicker();
  cancelCardGesture?.();images.cancel();regions.cancel();reader.cancelGesture();
  annotationRelink.start(id);annotationFocus.hideToolbar();highlightControls.render();
  toast('点击目标批注框或链接控件重新链接 · Esc 退出');
  workspace.viewport.focus({preventScroll:true});
}
function captureCardLayout(note) {
  tabAnnotations.ensure(note.id);
  const card=cards.get(note.id);if(!card)return null;
  const pageIndex=cardPageIndex(note),copy={...note};storeCardPosition(copy,card.offsetLeft,card.offsetTop);
  const singleScale=reader.getSinglePageScale(pageIndex),minHeight=getCardMinimumSize(card).height/singleScale;
  const headerHeight=card.querySelector('.card-meta-slot').offsetHeight/singleScale;
  return {pageIndex,position:copy.position,quoteHeight:0,quoteVisible:hasCardQuote(note),headerHeight,minHeight,cardSize:{...referenceCardSize(card,note),autoHeight:false,layoutVersion:3}};
}
function finishTransferredCard(id, before) {
  const note=state.notes.find(item=>item.id===id),card=cards.get(id);
  if(!note||!card||!before)return;
  // The compact metadata row exists for both sourced and standalone captions.
  note.cardSize=cardSizeAfterTransfer(before,hasCardQuote(note),card.querySelector('.card-meta-slot').offsetHeight/reader.getSinglePageScale(cardPageIndex(note)));
  applyCardSize(note,card);
}
function commitRelink(session,sourceId,targetId) {
  if(session!==state||switchingDocument||pickerActive)return false;
  const source=state.notes.find(note=>note.id===sourceId),target=state.notes.find(note=>note.id===targetId);
  if(!canRelinkMark(source)||!target||(target.type!=='link'&&!hasAnnotationContent(target)))return false;
  if(sourceId===targetId)return true;
  if(!closeEditor())return false;
  layoutCards();
  const sourceCard=captureCardLayout(source),targetCard=captureCardLayout(target);
  const result=relinkAnnotations(state.notes,{sourceId,targetId,sourceCard,targetCard,createId:()=>crypto.randomUUID()});
  if(!result||result.unchanged)return !!result;
  return workspace.preserveScroll(()=>{
    if(!clearSelection())return false;
    state.notes=result.notes;renderCards();
    finishTransferredCard(sourceId,targetCard);
    if(result.sourceCaptionId)finishTransferredCard(result.sourceCaptionId,sourceCard);
    reader.setAnnotations(state.notes);mutate();layoutCards();selectNote(sourceId);
    const message=result.sourceDisconnected&&result.targetDisconnected?'原文标记和批注框的原链接已断开，原内容均已保留':
      result.sourceDisconnected?(sourceCard?'原文标记的原链接已断开，原批注框已保留为无源批注':'原文标记的原链接已断开，链接控件已保留'):
      result.targetDisconnected?'批注框的原链接已断开，原标记已保留':'已重新链接批注';
    toast(message,false,true);return true;
  });
}

function beginReadingAreaResize() {
  const snapshot={session:state,view:state.doc?structuredClone(captureView()):null};
  readingAreaResizing=true;clearTimeout(viewTimer);
  resizeGeometryDirty=!!geometryFrame;
  if(geometryFrame){cancelAnimationFrame(geometryFrame);geometryFrame=0;}
  if(viewportGeometryFrame){cancelAnimationFrame(viewportGeometryFrame);viewportGeometryFrame=0;}

  return snapshot;
}
function finishReadingAreaResize(snapshot) {
  try {
    workspace.endWindowResize();
    if(snapshot?.session===state&&snapshot.view){
      reader.applyScale(reader.fitScale(),false);
      restoreReadingAnchor(snapshot.view);
      if(connectorLayoutKey!==geometryKey()||resizeGeometryDirty)layoutCards();
      else updateConnectorVisibility();
      reader.setInteractiveZoom(false);
      reader.schedule();
    }
  } finally {readingAreaResizing=false;readingHistory.resetGesture();scheduleViewSave();}
}
function setImmersivePanels(enabled) {
  if(document.body.dataset.immersive===String(enabled))return;
  $('#shell-toolbar').removeAttribute('data-page-jump');
  document.body.dataset.immersive=String(enabled);
  outline.setImmersive(enabled);pdfSearch.setImmersive(enabled);minimap.layout();
}

immersive=createImmersive({api,button:$('#fullscreen-button'),
  isBlocked:()=>!serviceReady||pickerActive||switchingDocument||composing,
  beforeChange:nativeTarget=>{
    outline.cancelResize();minimap.cancel();
    $('#minimap-options-panel').hidePopover();
    noteNavigation.cancel();readingHistory.flush();
    workspace.cancelPan();workspace.cancelZoom();inkTool.cancel();cancelCardGesture?.();images.cancel();regions.cancel();highlightControls.cancel();reader.cancelGesture();
    const snapshot=beginReadingAreaResize();
    snapshot.focus=document.activeElement;
    fullscreenTransition=true;shellToolbar.closeMenus();contextMenu.hide();dismissTextSelection();
    if(nativeTarget!==undefined){
      snapshot.preview=()=>{setImmersivePanels(nativeTarget);workspace.layout(false);};
      window.addEventListener('resize',snapshot.preview,{once:true});
    }
    return snapshot;
  },
  apply:(enabled,snapshot)=>{
    try {
      if(snapshot?.preview)window.removeEventListener('resize',snapshot.preview);
      setImmersivePanels(enabled);
      finishReadingAreaResize(snapshot);
      shellToolbar.layout();
      const focus=snapshot?.focus;
      if(focus?.isConnected&&focus.getClientRects().length)focus.focus({preventScroll:true});
      else workspace.viewport.focus({preventScroll:true});
    } finally {fullscreenTransition=false;}
  },onError:showError});

function commitInkErasure(session,changes) {
  if(session!==state||switchingDocument)return;
  const now=new Date().toISOString(),before=state.notes,after=[],updated=new Map();
  const ink=new Map([...changes.keys()].map(id=>[id,null]));
  // A mask never changes the stroke's anchor or the caption's dimensions.
  // Leave all other records untouched so history can share their snapshots.
  for(const note of before){
    const change=changes.get(note.id);
    if(!change||change.original!==note){
      after.push(note);
      if(change&&note.type==='ink')ink.set(note.id,note);
      continue;
    }
    let next=null;
    if(change.note){
      next={...change.note,updatedAt:now};
      ink.set(note.id,next);
    }else if(hasAnnotationContent(note)){
      const captured=captureCardLayout(note);
      next=standaloneCaption(note,{pageIndex:cardPageIndex(note),
        position:note.position||captured?.position||{x:30,y:(note.rects?.[0]?.[1]||0)*session.doc.pages[cardPageIndex(note)].height},
        cardSize:captured?.cardSize||note.cardSize});
      if(note.cardOrigin?.quote===undefined)next.quote='';
    }
    if(next)after.push(next);
    updated.set(note,next);
  }
  if(!updated.size){reader.annotations=before;reader.renderInkChanges(ink);return;}
  state.notes=after;
  state.selected=null;
  for(const [old,next] of updated){
    if(next?.type==='ink'){
      if(next.positionLinkId)linkSources.set(next.positionLinkId,next);
      if(cards.has(old.id))updateCard(next);
      else if(hasAnnotationContent(next)){createCard(next,true);queueObjectLayout(next);}
      continue;
    }
    if(old.positionLinkId)linkSources.delete(old.positionLinkId);
    removeCard(old.id);
    // Drop the old connector and refresh object-link labels. Pure ink has
    // no board control and therefore requires no board layout on release.
    if(!old.inkOnly)queueObjectLayout({id:old.id,cardOrigin:old.cardOrigin,cardAnchorId:old.cardAnchorId});
    if(next){createCard(next,true);queueObjectLayout(next);}
  }
  reader.commitInkChanges(state.notes,ink,new Set([...updated.keys()].map(note=>note.pageIndex)));
  mutate(null,{before,changed:updated.keys().next().value.id});
}

async function api(url, options = {}) {
  if (url !== '/api/health' && !serviceReady) throw new Error('请重启 PDF Noter，使用支持 PDF 旁批注的本地服务。');
  const response = await request(url, { timeoutMs:options.method === 'POST' ? 120000 : 15000, ...options, headers: { 'X-Pdf-Noter': '1', ...options.headers } });
  let result;
  try { result = await response.json(); }
  catch (cause) {
    if (response.ok) throw new RequestError('本地服务的响应未完整接收，请重新连接后核对保存状态。', {kind:'network',cause});
    result = {};
  }
  if (!response.ok && response.status === 404 && result.error === 'API endpoint not found' && ['/api/open','/api/pick','/api/restore'].includes(url)) throw new Error('本地服务版本过旧，请重启 PDF Noter。');
  if (!response.ok) { const error = new Error(result.error || result.message || `请求失败 (${response.status})`); error.status = response.status; throw error; }
  return result;
}
function toast(message, error = false, right = false) {
  let host = right?$('#relink-toast'):$('#toast');
  if(!host){host=document.createElement('div');host.id='relink-toast';host.setAttribute('aria-live','polite');document.body.append(host);}
  const notice = document.createElement('div');
  notice.className = 'toast-message' + (error ? ' error' : '');
  notice.textContent = message;
  host.hidden = false;
  host.append(notice);
  const duration = matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 120;
  const outside = {transform:right?'translateX(calc(100% + 28px))':'translateX(calc(-100% - 28px))', opacity:0};
  const inside = {transform:'translateX(0)', opacity:1};
  notice.animate([outside, inside], {duration, easing:'ease-out'});
  // Each notice expires independently; new notices overlap at the same anchor.
  let timer, leaving;
  function pause() {
    clearTimeout(timer);
    if (leaving) {
      leaving.onfinish = null;
      leaving.cancel();
      leaving = null;
    }
  }
  function startCountdown() {
    clearTimeout(timer);
    timer = setTimeout(() => {
      leaving = notice.animate([inside, outside], {duration, easing:'ease-in', fill:'forwards'});
      leaving.onfinish = () => {
        notice.remove();
        host.hidden = !host.childElementCount;
      };
    }, 2000);
  }
  notice.addEventListener('pointerenter', pause);
  notice.addEventListener('pointerleave', startCountdown);
  if (!notice.matches(':hover')) startCountdown();
  return notice;
}
let serviceProbe=null;
function showError(error) {
  if (error?.name === 'AbortError') return;
  if (['network','timeout'].includes(error?.kind) || /failed to fetch|networkerror|load failed/i.test(error?.message || '')) {
    if(error.requiresReconnect || !serviceReady || [...sessions.values()].some(s=>s.saveUncertain)){
      $('#connection-status').hidden=false;return;
    }
    if(!serviceProbe){
      serviceProbe=api('/api/health',{retries:0,timeoutMs:3500}).then(health=>{
        requireCompatibleService(health);
        if($('#connection-status').hidden)toast(error.kind==='timeout'?
          '这次操作响应超时，本地服务仍在运行。请核对操作结果。':
          '请求被中断，本地服务仍在运行。请核对操作结果。',true);
      }).catch(()=>{$('#connection-status').hidden=false;}).finally(()=>{serviceProbe=null;});
    }
    return;
  }
  toast(error?.message || '操作暂时无法完成，请重试。', true);
}
function setSaveStatus(text, mode = '') { const el = $('#save-status'); el.classList.toggle('busy', mode === 'busy'); el.classList.toggle('error', mode === 'error'); el.lastElementChild.textContent = text; el.title = '保存 (Ctrl+S)' + (state.doc?.notesPath ? `\nPDF：${state.doc.sourcePath}\n批注：${state.doc.notesPath}` : ''); }
function isDirty() { return sessionDirty(state); }
function addTabCommands(id, add) {
  const doc = sessions.get(id)?.doc;
  if (!doc) return;
  const {name, sourcePath} = doc;
  if(noteSync?.enabled)add('笔记同步设置','sync-binding',!!sourcePath,()=>noteSync.editBinding(sessions.get(id)));
  async function copy(value, message) {
    try { await navigator.clipboard.writeText(value); }
    catch { throw new Error('复制失败，请检查系统剪贴板后重试。'); }
    toast(message);
  }
  add('复制 PDF 名称', 'copy-pdf-name', !!name, () => copy(name, 'PDF 名称已复制'));
  add('复制完整路径', 'copy-pdf-path', !!sourcePath, () => copy(sourcePath, 'PDF 完整路径已复制'));
  add('打开 PDF 所在位置', 'reveal-pdf', !!sourcePath, () =>
    api(`/api/documents/${encodeURIComponent(id)}/reveal`, {method:'POST', headers:{'Content-Type':'application/json'}, body:'{}'}));
}
function reorderTab(id,before) {
  if(!sessions.has(id)||id===before||before!==null&&!sessions.has(before))return;
  const rows=[...sessions].filter(([key])=>key!==id);
  rows.splice(before===null?rows.length:rows.findIndex(([key])=>key===before),0,[id,sessions.get(id)]);
  sessions.clear();
  for(const [key,session] of rows)sessions.set(key,session);
  renderTabs();
}
// Display only. A change of view does not mutate the other open documents.
// Edits, saves, conflict handling and exit always use the actual snapshots.
const tabBadges=new WeakMap();
function renderTabs(dirtyState,{switchView=false}={}) {
  const entries=[...sessions.values()].map(s=>{
    const known=(s===state?dirtyState:undefined)??(switchView?tabBadges.get(s):undefined);
    const dirty=known??sessionDirty(s);
    tabBadges.set(s,dirty);
    return {...s.doc,dirty,saving:!!s.saving,conflict:s.conflict||s.saveUncertain||s.syncLocked};
  });
  shell.renderTabs(entries,state.doc?.id);
  noteSync?.changed();
}
function refreshSaveStatus(knownDirty,options) {
  refreshAiUI();
  // Activating a tab has already rendered its badge. Reading the same display
  // state twice used to serialize both the entire book and AI replay history.
  const partial=typeof knownDirty==='boolean';
  const dirty=knownDirty??(options?.switchView?tabBadges.get(state):undefined)??isDirty();
  renderTabs(dirty,options);
  if(!partial){shellToolbar.setDocument(!!state.doc);syncReadingModeControls();translations.sync();ocr.sync();}
  $('#save-status').disabled = !state.doc; $('#export-button').disabled = !state.doc; $('#draft-import').disabled = !state.doc;
  if (!state.doc) { setSaveStatus('选择 PDF 开始阅读'); $('#draft-download').hidden=true; return; }
  if (state.conflict) setSaveStatus(state.draftError?'保存冲突 · 请下载草稿':'保存冲突 · 草稿已保留', 'error');
  else if (state.saveUncertain) setSaveStatus('保存结果待核对', 'error');
  else if (state.saving) setSaveStatus('正在保存…', 'busy');
  else setSaveStatus(dirty ? '未保存 · Ctrl+S' : '已保存到 PDF 旁');
  let recovery = !!state.recoveryDraft || !!state.recoveryDrafts.length; try { recovery ||= !!localStorage.getItem(recoveryKey(state.doc.id)); } catch {}
  $('#draft-download').hidden = !dirty && !state.conflict && !state.saveUncertain && !recovery;
}
function draftKey(id) { return `pdf-noter-draft:${id}`; }
function recoveryKey(id) { return `pdf-noter-recovery:${id}`; }
function retainDraft(session=state,knownDirty) { return drafts.retain(session,knownDirty); }
function mutate(adoptId=null,replacement=null) {
  if(syncReadOnly(state))throw new Error('请先完成笔记同步冲突处理。');
  state.editGeneration++;
  if (!state.editSession) history.commit(state.notes,null,adoptId?{adopt:[adoptId]}:undefined,replacement?.before);
  // A single differing record proves a dirty document. If erasing might have
  // restored the saved state, use the full comparison as usual.
  const differs=replacement&&(state.notes.length!==state.savedNotes.length||
    semanticSnapshot(state.notes.find(n=>n.id===replacement.changed))!==
    semanticSnapshot(state.savedNotes.find(n=>n.id===replacement.changed)));
  const dirty=differs||isDirty();
  retainDraft(state,dirty);refreshSaveStatus(dirty,replacement?{switchView:true}:undefined);
  updateCounts();
}

function captureSaveSnapshot(session) {
  const annotations=structuredClone(session.notes), aiHistory=structuredClone(withVersionSummary(session.aiHistory));
  return {annotations,aiHistory,snapshot:documentSnapshot(annotations,aiHistory)};
}
// Only an acknowledged snapshot or the original disk baseline permits a later write.
function reconcileSavedRevision(session, remote, requested=captureSaveSnapshot(session), confirmedOnly=false) {
  const doc=session.doc, disk=documentSnapshot(remote.annotations,remote.aiHistory);
  const attempt=session.saveAttempt;
  let accepted=requested?.snapshot===disk ? requested : null;
  if(!accepted && attempt && remote.revision===attempt.revision+1){
    const submittedSnapshot=attempt.snapshot??documentSnapshot(attempt.annotations,attempt.aiHistory);
    if(disk===submittedSnapshot)accepted=attempt;
  }
  if(accepted){
    doc.revision=remote.revision; doc.notesVersion=remote.notesVersion;
    doc.annotations=remote.annotations; doc.aiHistory=remote.aiHistory;
    session.savedNotes=accepted.annotations; session.savedAiHistory=accepted.aiHistory??emptyAiHistory();
    session.savedSnapshot=disk; session.needsUpgrade=remote.notesVersion!==SIDECAR_VERSION;
  }else if(confirmedOnly||remote.revision!==doc.revision || disk!==documentSnapshot(doc.annotations||[],doc.aiHistory)){
    session.conflict=true;
    return false;
  }
  session.conflict=false; session.saveUncertain=false; session.saveAttempt=null;
  return true;
}
async function saveNow(session = state) {
  if(session.syncLocked||session.syncReload)throw new Error('此笔记正在处理同步冲突，请使用「完成合并」。');
  if(session===state)finishNudge();
  if (!session.doc) return;
  if (session.pendingUploads.size) await Promise.all([...session.pendingUploads]);
  if(session===state)inkTool?.cancel();
  if (session === state) flushEditor();
  if (!session.saveUncertain && !session.saveAttempt && !session.saving &&
      !aiBatches.scopes(session).some(scope=>scope.state==='editing')) await session.widthRepair?.start(true);
  if (session === state) flushEditor();
  session.history.commit(session.notes);
  const doc=session.doc, {annotations,aiHistory,snapshot}=captureSaveSnapshot(session);
  const savedFrames=aiBatches.completed(session).filter(f=>!session.viewState?.hiddenAiScopes?.includes(f.id));
  const previous=session.saving || Promise.resolve();
  let submitted=false;
  const operation=previous.catch(()=>{}).then(async()=>{
    const checking=session.conflict || session.saveUncertain;
    if(checking){
      const remote=await api(`/api/documents/${doc.id}`);
      if(!reconcileSavedRevision(session,remote,{annotations,aiHistory,snapshot})){
        const error=new Error(`本标签基于修订 ${doc.revision}，当前磁盘修订为 ${remote.revision}，内容存在差异。`);
        error.status=409; throw error;
      }
    }
    if(snapshot===session.savedSnapshot && !session.needsUpgrade){
      if(checking)await retainDraft(session);
      return;
    }
    session.saveAttempt={documentId:doc.id,revision:doc.revision,annotations,aiHistory,snapshot}; retainDraft(session);
    submitted=true;
    const result=await api(`/api/documents/${doc.id}/annotations`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({annotations,aiHistory,revision:doc.revision})});
    if(!Number.isInteger(result.revision) || result.revision!==doc.revision+1)throw new RequestError('保存响应不完整，请重新连接后核对。',{kind:'network'});
    session.saveAttempt=null; doc.revision=result.revision; doc.notesVersion=SIDECAR_VERSION; session.needsUpgrade=false;
    doc.annotations=annotations; doc.aiHistory=aiHistory;
    session.savedSnapshot=snapshot; session.savedNotes=annotations;session.savedAiHistory=aiHistory; retainDraft(session);
    if(session.viewState&&savedFrames.length){session.viewState.pastAiScopes=savedFrames;persistView(session).catch(showError);}
  }).catch(async error=>{
    if(submitted){
      if(['network','timeout'].includes(error.kind)||error.status>=500)session.saveUncertain=true;
      else session.saveAttempt=null;
    }
    if(error.status===409){
      session.conflict=true;
      let reason=error.message;
      if(submitted){
        // A different client may already have saved this exact AI batch. A
        // rejected POST did not write anything. Read once, never replay it.
        const remote=await api('/api/documents/'+doc.id).catch(()=>null);
        if(remote&&reconcileSavedRevision(session,remote,{annotations,aiHistory,snapshot},true)){
          await retainDraft(session);return;
        }
        reason=remote?`本标签基于修订 ${doc.revision}，当前磁盘修订为 ${remote.revision}，内容存在差异。`:'磁盘修订已变化，暂时无法重新核对。';
      }
      try{await retainDraft(session);}
      catch{throw new Error(reason+' 此次保存未写入磁盘。本标签的恢复草稿写入失败，请保留窗口并下载草稿。');}
      throw new Error(reason+' 磁盘内容保持原样，本标签的批注和 AI 历史已保存在草稿中。');
    }
    retainDraft(session); throw error;
  }).finally(()=>{if(session.saving===operation)session.saving=null;refreshSaveStatus();});
  session.saving=operation; refreshSaveStatus(); return operation;
}
async function confirmLeave(session = state, tasks='') {
  if(session.pendingUploads.size){toast('正在完成此文档的图片插入…');await Promise.all([...session.pendingUploads]);}
  if (session===state && !clearSelection()) return false;
  if (session.saving) { try { await session.saving; } catch {} }
  if (!sessionDirty(session) && !session.saveUncertain && !session.conflict) {
    if(!tasks)return true;
    return await choose('关闭后将暂停任务',tasks,[['cancel','继续阅读',true],['close','暂停并关闭']])==='close';
  }
  const status=session.conflict?'有保存冲突。选择保存会重新核对磁盘版本。':'还有未保存的修改。';
  const result=await choose(tasks?'关闭后将暂停任务':'保存当前修改？',`${session.doc.name} ${status}${tasks?'\n'+tasks:''}`,[['save',tasks?'保存并关闭':'保存',true],['discard','放弃修改'],['cancel','取消']]);
  if(result==='save') { await saveNow(session); return !sessionDirty(session)&&!session.saveUncertain&&!session.conflict; }
  if(result!=='discard')return false;
  session.notes=structuredClone(session.savedNotes);session.aiHistory=structuredClone(session.savedAiHistory); session.saveAttempt=null;session.saveUncertain=false;session.recoveryDraft=null;session.recoveryDrafts=[];
  await drafts.write(session,null,null,true);session.conflict=false;session.history.reset(session.notes);
  if(session===state){renderCards();reader.setAnnotations(session.notes);}refreshSaveStatus();return true;
}
function changedMarkPages(previous,next) {
  const byId=new Map(previous.map(note=>[note.id,note])), pages=new Set();
  const paints=n=>n&&!['text','link'].includes(n.type)&&n.surface!=='notes';
  const paintKey=n=>[n.type,n.pageIndex,n.rects,n.color,n.style,n.textColor,n.quote,n.strokes,n.erasures,n.inkOnly,n.ai,n.assetId,n.svgAssetId,n.surface];
  for(const n of next){
    const old=byId.get(n.id);byId.delete(n.id);
    if(!(paints(n)||paints(old)))continue;
    if(!old||JSON.stringify(paintKey(n))!==JSON.stringify(paintKey(old))){
      if(paints(old))pages.add(old.pageIndex);
      if(paints(n))pages.add(n.pageIndex);
    }
  }
  for(const old of byId.values())if(paints(old))pages.add(old.pageIndex);
  return pages;
}
function undoDocument(redo = false) {
  if (!state.doc || switchingDocument || syncReadOnly(state)) return;
  if (!clearSelection()) return;
  const previous=state.notes;
  const notes = redo ? history.redo() : history.undo(); if (!notes) return;
  state.selected = null; images?.select(null); renderCards(); reader.setAnnotations(notes,changedMarkPages(previous,notes));
  retainDraft(); refreshSaveStatus(); updateCounts(); scheduleGeometry();
}
async function hydrateNotes(doc,signal) {
  const notes = structuredClone(doc.annotations || []), attached = [], ids = new Set(notes.flatMap(annotationIds));
  for (const note of notes) {
    if (note.type === 'image') { note.surface ||= 'pdf'; continue; }
    if (!note.assetId) continue;
    let id=`attachment-${note.id.slice(0,220)}`, suffix=0; while(ids.has(id))id=`attachment-${note.id.slice(0,220)}-${++suffix}`;
    ids.add(id); const page=doc.pages[cardPageIndex(note)];
    attached.push({id,type:'image',surface:'notes',pageIndex:cardPageIndex(note),assetId:note.assetId,
      rects:[[.08,Math.max(0,Math.min(.7,(note.position?.y??note.rects[0][1]*page.height)/page.height)),.4,.25]],
      quote:'批注附图',comment:'',commentHtml:'',commentSource:'',color:note.color||LEAF_COLORS[0],style:'light',createdAt:note.createdAt,updatedAt:note.updatedAt});
    delete note.assetId;
  }
  const converted=await migrateReadingCardSizes([...notes,...attached],doc,workspace.measureViewportWidth({pinned:outline.pinned,view:doc.viewState||{}}),doc.aiHistory,signal);
  return {...converted, migrated:attached.length>0||converted.migrated};
}
function flushEditor() { if (state.editor) { state.editor.flush(); finishCardSize(); } }
async function replaceSearchNotes(session,prepare,activeRequest){
  if(state!==session||syncReadOnly(session)||switchingDocument||!closeEditor())return null;
  finishNudge();
  const generation=session.editGeneration;
  const valid=()=>activeRequest()&&state===session&&!syncReadOnly(session)&&!switchingDocument&&!session.editSession&&session.editGeneration===generation;
  const result=await prepare(valid);
  if(!valid()||!result)return null;
  if(!result.updates.size)return result;
  const before=session.notes,updatedAt=new Date().toISOString(),next=[];
  let measuredAt=performance.now();
  for(const note of before){
    const fields=result.updates.get(note.id);
    if(!fields){next.push(note);continue;}
    const changed={...note,...fields,updatedAt};
    if(changed.type==='link'){
      changed.cardSize=positionLinks.descriptionSize(note,changed.description);
      if(performance.now()-measuredAt>=12){
        await new Promise(resolve=>setTimeout(resolve,0));
        if(!valid())return null;
        measuredAt=performance.now();
      }
    }
    if(changed.type!=='text'||hasAnnotationContent(changed))next.push(changed);
  }
  session.notes=next;
  if(session.selected&&!next.some(note=>note.id===session.selected)){
    session.selected=null;session.selectedPart=null;
  }
  mutate();
  renderCards();reader.setAnnotations(next,changedMarkPages(before,next));positionLinks.render();scheduleGeometry();
  return result;
}
function updateContent(record,{setStrokeColor=false}={}) {
  if(syncReadOnly(state))return;
  const note = state.notes.find(item => item.id === record.id) || (state.editSession?.pending?.id === record.id ? state.editSession.pending : null); if (!note) return;
  let changed = false, appearanceChanged=false;
  if(note.type==='ink' && !note.inkOnly && (setStrokeColor||record.color!==note.color) && record.color
      && note.strokes?.some(stroke=>stroke.color!==record.color)){
    note.strokes=note.strokes.map(stroke=>({...stroke,color:record.color}));
    changed=appearanceChanged=true;
  }
  for (const key of ['comment', 'commentHtml', 'commentSource', 'color', 'style', 'textColor']) {
    if (note[key] === record[key]) continue;
    if(['color','style','textColor'].includes(key))appearanceChanged=true;
    if (record[key] === undefined) delete note[key];
    else note[key] = record[key];
    changed = true;
  }
  if (!changed) return;
  if(note.positionLinkId && hasAnnotationContent(note)){
    linkSources.delete(note.positionLinkId);
    delete note.positionLinkId;
  }
  note.updatedAt = new Date().toISOString();
  if (note.type === 'text') {
    const present=state.notes.includes(note), content=hasAnnotationContent(note);
    if (content && !present) state.notes.push(note);
    else if (!content && present) { state.notes=state.notes.filter(item=>item!==note); state.editSession.pending=note; }
  }
  if(state.editSession&&(state.editSession.aiOriginal||note.ai))adoptHumanChanges(state);
  if(state.notes.includes(note)) {
    if(!cards.has(note.id)&&hasAnnotationContent(note)){
      const card=createCard(note,true);
      const edit=state.editSession;
      if(card&&edit?.id===note.id&&edit.zoomLevel!==cardZoomLevel(note))storeCardZoom(note,card,edit);
    }else updateCard(note);
  }
  else removeCard(note.id);
  reader.setAnnotations(state.notes,appearanceChanged?[note.pageIndex]:[],note); mutate();queueObjectLayout(note);
}
function closeEditor() {
  return state.editor?workspace.preserveScroll(closeEditorInPlace):closeEditorInPlace();
}
function closeEditorInPlace() {
  if(state.editor?.insertingImages){toast('正在完成此文档的图片插入…');return false;}
  cardMetadata?.close();
  if(!state.editor&&!state.editSession)return true;
  const position = state.editor?.scrollPosition();
  // Validate before detaching: an oversized or invalid edit must remain recoverable.
  try { flushEditor(); } catch (error) { showError(error); return false; }
  if (state.editor) { const editor = state.editor; state.editor = null; editor.destroy(); }
  finishCardSize(); $('#annotation-composer')?.remove();
  const card = cards.get(state.editSession?.id);
  if (position && card) {
    const scroll = card.querySelector('.card-scroll');
    restoreBodyScroll(scroll, position);
    if (position.offset !== undefined && scroll.querySelector('[data-flowchart-state="loading"]')) {
      const binding = cardBindings.get(card), ready = binding.contentReady, top = scroll.scrollTop, session = state;
      ready.then(() => {
        if (state === session && state.editSession?.id !== card.dataset.id && card.isConnected &&
            binding.contentReady === ready && scroll.scrollTop === top) restoreBodyScroll(scroll, position);
      });
    }
  }
  if (state.editSession) {const n=state.notes.find(n=>n.id===state.editSession.id)||state.editSession.pending;history.commit(state.notes);state.editSession=null;queueObjectLayout(n);}
  return true;
}
function clearSelection(options) {
  resetAnnotationKeys();
  finishNudge();boardSelection?.reset();annotationRelink?.cancel();
  noteNavigation?.cancel();
  if (switchingDocument) return false;
  highlightControls?.cancel();highlightControls?.hidePicker();
  inkTool?.reset();cancelCardGesture?.(); positionLinks?.cancelGesture();images?.cancel(); regions?.cancel(); reader.cancelGesture();
  if(!options?.preservePan)workspace.cancelPan();
  const previous=state.selected;
  const clearNative=!options?.preserveCaret||!getSelection()?.isCollapsed;
  if(!previous && !state.editor && !state.editSession && !state.selection){
    cardMetadata?.close();dismissTextSelection(clearNative);if(clearNative)getSelection()?.removeAllRanges();
    if(!options?.leaving)workspace.viewport.focus({preventScroll:true});
    return true;
  }
  if (!closeEditor()) return false;
  paintSelection(state.notes.find(n=>n.id===previous),false);state.selected=null;state.selectedPart=null; dismissTextSelection(clearNative);
  highlightControls?.render();
  cards.get(previous)?.classList.remove('selected');
  images?.select(null); annotationFocus?.render();
  if(clearNative)getSelection()?.removeAllRanges();
  if(!options?.leaving)workspace.viewport.focus({preventScroll:true});
  regions?.render();return true;
}
function cardScale() { return workspace.ratio() * workspace.canvasScale; }
// Positions stay in their original coordinate system. Apply the display revision
// to dimensions and contents together so stored sizes retain the same line breaks.
function cardModeScale() { return reader.scale / reader.singlePageScale; }
function cardRenderScale(note,level) { return cardModeScale() * cardDisplayScale(note,level); }
function referenceCardSize(card,note) {
  const scale=reader.getSinglePageScale(cardPageIndex(note));
  return withCardZoom({width:card.offsetWidth/scale,height:card.offsetHeight/scale},cardZoomLevel(note));
}
function cardWidth(card) { return card.offsetWidth * cardRenderScale(cardBindings.get(card).note); }
function cardHeight(card) { return card.offsetHeight * cardRenderScale(cardBindings.get(card).note); }
function cardLane(note,board=readingBounds($('#notes-board'))) {
  const lane=reader.getNotesClientRect(cardPageIndex(note)),scale=cardScale();
  return {x:(lane.left-board.left)/scale,y:(lane.top-board.top)/scale,width:lane.width/scale,height:lane.height/scale,mirror:lane.mirror};
}
function cardLeft(note,width,lane=cardLane(note),margin=BOARD_SIDE_MARGIN) {
  const offset=Math.max(margin,Math.min(lane.width-width-margin,(note.position?.x??30)*cardModeScale()));
  return lane.x+offset;
}
function storeCardPosition(note,x,y) {
  const lane=cardLane(note),page=reader.getPageClientRect(cardPageIndex(note)),board=readingBounds($('#notes-board'));
  note.position={x:(x-lane.x)/cardModeScale(),y:(y-(page.top-board.top)/cardScale())/reader.getPageScale(cardPageIndex(note))};
}
function initialCardWidth(note, card, laneWidth=cardLane(note).width) {
  const pageWidth = state.doc.pages[cardPageIndex(note)].width * reader.getSinglePageScale(cardPageIndex(note));
  const max = maxCardLayoutWidth(laneWidth,cardRenderScale(note));
  for (const fraction of [.4,.5,.6,.7,.8]) {
    card.style.width = `${Math.min(max, pageWidth * fraction)}px`;
    const body = card.querySelector('.card-body'), line = parseFloat(getComputedStyle(body).lineHeight) || 23;
    if (body.scrollHeight <= line * 12 + 1 || fraction === .8) break;
  }
  return cardWidth(card);
}
function applyCardSize(note, card, laneWidth=cardLane(note).width, deferred=false, minimumSize) {
  const scale=cardRenderScale(note), max=maxCardLayoutWidth(laneWidth,scale);
  const single=reader.getSinglePageScale(cardPageIndex(note)), size=note.cardSize, binding=cardBindings.get(card);
  const key=[scale,single,max,size?.width,size?.height,size?.autoHeight].join('/');
  if(deferred && binding.sizeKey===key)return;
  binding.sizeKey=key;
  card.style.transform=`scale(${scale})`;
  card.style.transformOrigin='0 0';
  card.style.setProperty('--card-layout-scale',scale);
  card.style.maxWidth=`${max}px`;
  const minimum=minimumSize||getCardMinimumSize(card);
  card.style.minWidth=`${Math.min(max,minimum.width)}px`;card.style.minHeight=`${minimum.height}px`;
  card.style.height = !size || size.autoHeight ? autoFitCardHeight(minimum.height) : `${Math.max(minimum.height, size.height * single)}px`;
  if (!size) { initialCardWidth(note, card,laneWidth); if(!deferred)updateCardOverflow(card); return; }
  card.style.width = `${Math.min(max, Math.max(minimum.width, size.width * single))}px`;
  if(!deferred)updateCardOverflow(card);
}
function storeCardZoom(note,card,edit) {
  // Size-less cards get their natural dimensions once, before applying zoom.
  // Returning to level 3 in the same edit restores their automatic layout.
  if(!edit.initialSize&&edit.zoomLevel===DEFAULT_CARD_ZOOM){
    delete note.cardSize;
    return;
  }
  if(!note.cardSize){
    applyCardSize(note,card);
    note.cardSize={...referenceCardSize(card,note),autoHeight:true,layoutVersion:3};
  }
  note.cardSize=withCardZoom(note.cardSize,edit.zoomLevel);
}
function setEditorCardZoom(level) {
  const edit=state.editSession;
  if(!edit||syncReadOnly(state))return;
  const note=state.notes.find(n=>n.id===edit.id)||edit.pending;
  if(!note||level===edit.zoomLevel)return;
  edit.zoomLevel=level;
  const card=cards.get(note.id);
  if(card){
    storeCardZoom(note,card,edit);
    cardPreviews.discard(card);
    if(note.ai||edit.aiOriginal)adoptHumanChanges(state);
    mutate();
  }
  workspace.preserveScroll(()=>layoutObjects([note]));
}
function finishCardSize() {
  const session = state.editSession, note = state.notes.find(n => n.id === session?.id);
  if (!note) return;
  if (!hasAnnotationContent(note)) {
    removeCard(note.id);
    if(note.cardPageIndex!==undefined||note.cardOrigin){
      for(const key of ['cardPageIndex','cardOrigin','position','cardSize'])delete note[key];
      mutate();
    }
    return;
  }
  const changed = semanticSnapshot([note]) !== session.before;
  let card = cards.get(note.id); if (!card) card = createCard(note);
  if (!changed) return;
  const old = JSON.stringify(note.cardSize);
  // The first automatic size is derived from the rendered card. Flowcharts
  // can finish after this synchronous edit transaction and trigger layout.
  if (!session.hadCard) {
    if(session.zoomLevel!==DEFAULT_CARD_ZOOM)return;
    delete note.cardSize;
    applyCardSize(note, card);
    if (old !== undefined) mutate();
    return;
  }
  const sameText=session.openingText.every((value,i)=>value===[note.comment,note.commentHtml,note.commentSource][i]);
  if(sameText)return;
  if(session.initialSize?.autoHeight===false){
    if(session.hadScroll)return;
    const scale=reader.getSinglePageScale(cardPageIndex(note));
    const fitted=measureFittedCardHeight(card,getCardMinimumSize(card).height)/scale;
    const height=fitted+session.extraHeight;
    if(note.cardSize.height!==height){note.cardSize={...note.cardSize,height};applyCardSize(note,card);mutate();}
    return;
  }
  const width = session.initialSize?.width??session.width;
  note.cardSize = withCardZoom({width, height:session.hadScroll ? session.height : referenceCardSize(card,note).height, autoHeight:!session.hadScroll,layoutVersion:3},session.zoomLevel);
  applyCardSize(note, card);
  if (!session.hadScroll) note.cardSize.height = referenceCardSize(card,note).height;
  if (JSON.stringify(note.cardSize) !== old) mutate();
}
function enqueueNavigation(work) {
  const next=documentLoad.catch(()=>{}).then(work);documentLoad=next;return next;
}
function captureView() {
  if (!state.doc || !reader.document || !reader.pages.length) return state.viewState;
  const page=reader.getPageClientRect(reader.currentPage), view=readingBounds(workspace.viewport);
  if(!page?.height)return state.viewState;
  state.viewState={pageIndex:reader.currentPage,offsetY:(view.top-page.top)/page.height,
    layoutReference:workspace.layoutReference,cleanReading:reader.cleanReading,showConnectors:!workspace.sheet.hasAttribute('data-hide-connectors'),
    ...(state.viewState?.cleanTight?{cleanTight:true}:{}),
    ...(state.viewState?.cleanColumns?{cleanColumns:state.viewState.cleanColumns}:{}),
    ...(reader.cleanReading&&state.viewState?.cleanReturnView?{cleanReturnView:state.viewState.cleanReturnView}:{}),
    ...(state.viewState?.minimap?{minimap:state.viewState.minimap}:{}),
    ...(state.viewState?.highlightDefaults?{highlightDefaults:state.viewState.highlightDefaults}:{}),
    ...(state.viewState?.translation?{translation:state.viewState.translation}:{}),
    offsetX:workspace.viewport.scrollLeft/Math.max(1,workspace.notesLayer.offsetWidth*workspace.canvasScale),canvasScale:workspace.canvasScale,
    pastAiScopes:state.viewState?.pastAiScopes||[],hiddenAiScopes:state.viewState?.hiddenAiScopes||[],outlineExpanded:state.viewState?.outlineExpanded || [],readingMode:reader.readingMode,coverSingle:reader.coverSingle};
  return state.viewState;
}
function persistView(session=state, keepalive=false) {
  if(!session.doc || !session.viewState)return Promise.resolve();
  const id=session.doc.id, body=JSON.stringify({viewState:session.viewState});
  const next=(viewQueues.get(id)||Promise.resolve()).catch(()=>{}).then(()=>api(`/api/documents/${id}/view`,{method:'POST',headers:{'Content-Type':'application/json'},body,keepalive,timeoutMs:5000}));
  viewQueues.set(id,next);next.catch(showError);return next;
}
function scheduleViewSave() {
  clearTimeout(viewTimer);if(!state.doc||switchingDocument||readingAreaResizing)return;
  viewTimer=setTimeout(()=>{captureView();persistView();},250);
}
function leaveActiveView(leavingForHome=false) {
  outline.cancelResize();minimap.cancel();
  if(composing) { toast('请先完成当前输入。'); return false; }
  if(!clearSelection({leaving:leavingForHome}))return false;contextMenu.hide();positionLinks.cancel();
  readingHistory.flush();
  switchingDocument=true;
  clearTimeout(viewTimer);
  if(state.doc){
    captureView();persistView();
    const dirty=sessionDirty(state);
    tabBadges.set(state,dirty);
    retainDraft(state,dirty);
    reader.captureTabPreview();
  }
  return true;
}
function releaseView({selectionCleared=false}={}) {
  // Reading the native selection after changing the minimap forces layout of
  // the entire outgoing page. leaveActiveView already cleared it on navigation.
  if(!selectionCleared)dismissTextSelection();
  rotationDial.finish();
  originalImageViewer.close();
  objectQueue.clear();cancelAnimationFrame(objectFrame);objectFrame=0;finishNudge();pageJumpHint=null;
  tabAnnotations.cancel();mountSizing=null;
  cardPreviews.reset();minimap.deactivate();
  translations.dismiss(false);
  cardMetadata.close();
  if(selectionCleared&&state.doc)tabCache.keep(state,cards,visibleConnectors,reader);
  else tabCache.forget(state);
  positionLinks.reset();
  images.reset();
  outlineTargetSelection=null;
  cancelAnimationFrame(outlinePositionFrame);outlinePositionFrame=0;
  pdfPrinter.clear();pdfSearch.deactivate();readingHistory.resetGesture();
  noteNavigation.cancel();
  workspace.cancelZoom();
  setRaisedConnector(null);
  linkSources.clear();objectBottoms.clear();notesExtent=0;cards.clear();$('#cards').replaceChildren();
  connectorGeometry.clear();connectorIndex.clear();dirtyConnectors.clear();previousConnectorView=null;
  visibleConnectors.clear();connectorNodes.clear();$('#connector-paths').replaceChildren();
  reader.unload();
}
function syncReadingModeControls() {
  syncCanvasZoomControl();
  const clean=!!state.doc && reader.cleanReading;
  $('#clean-reading').checked=clean;
  $('#show-connectors').checked=!workspace.sheet.hasAttribute('data-hide-connectors');
  $('#show-connectors').disabled=clean;
  for(const control of document.querySelectorAll('[data-tool]:not([data-tool=select]),#mouse-options,#mouse-options-panel input,#notes-list-button'))control.disabled=!state.doc || clean;
  const side=reader.translationView?.mode==='side';
  const columns=$('#clean-columns');
  $('#clean-columns-option').hidden=!clean;
  columns.value=side?'1':String(state.viewState?.cleanColumns||'');
  columns.disabled=!clean||side;
  $('#clean-tight-option').hidden=!clean;
  $('#clean-tight').checked=!!state.viewState?.cleanTight;
  $('#clean-tight').disabled=!reader.cleanGrid;
  columns.title=side?uiText('左侧译文对照中，退出对照后可切换双页'):'';
  $('#reading-mode').value=reader.readingMode;$('#cover-single').checked=reader.coverSingle;
  $('#cover-single').parentElement.hidden=reader.readingMode!=='double'||reader.cleanGrid;
  $('#reading-mode').disabled=!state.doc||side||reader.cleanGrid;$('#cover-single').disabled=!state.doc||side;
  $('#reading-mode').title=side?columns.title:reader.cleanGrid?uiText('纯净浏览，每行 {0} 页',reader.pageColumns):
    uiText('阅读视图：{0}',uiText(reader.readingMode==='double'?'双页连续':'单页连续'));
}
document.addEventListener('pdf-noter-language',syncReadingModeControls);
function applyReadingLayout(view) {
  const wasClean=reader.cleanReading, side=reader.translationView?.mode==='side';
  const mode=side?'single':view.readingMode||'single';
  const cleanChanged=wasClean!==view.cleanReading || (wasClean && (state.viewState.cleanColumns!==view.cleanColumns||!!state.viewState.cleanTight!==!!view.cleanTight));
  if(cleanChanged){
    if(!wasClean&&view.cleanReading)setTool('select');
    state.viewState.cleanTight=!!view.cleanTight;
    if(view.cleanReading)state.viewState.cleanColumns=view.cleanColumns;
    state.viewState.cleanReturnView=view.cleanReturnView;
    workspace.setCleanLayout(view.cleanReading,view.cleanColumns,view.cleanTight);
    workspace.contentHeight(0);
  }
  workspace.readingMode(mode,!cleanChanged);reader.setReadingMode(mode,!side&&view.coverSingle);
  if(wasClean&&!view.cleanReading)renderCards(true);
  syncReadingModeControls();layoutCards();
  if(cleanChanged)refreshAiUI();
}
function cameraAnchorPage() {
  const view=readingBounds(workspace.viewport),current=reader.currentPage;
  const overlap=r=>Math.max(0,Math.min(r.right,view.right)-Math.max(r.left,view.left))*Math.max(0,Math.min(r.bottom,view.bottom)-Math.max(r.top,view.top));
  if(overlap(reader.getPageClientRect(current)))return current;
  const stage=readingBounds(reader.stage),unit=workspace.ratio()*workspace.canvasScale;
  let best=0,index=current;
  for(const page of reader.pages){
    const b=page.layoutBox,r={left:stage.left+b.left*unit,top:stage.top+b.top*unit,
      right:stage.left+(b.left+b.width)*unit,bottom:stage.top+(b.top+b.height)*unit},area=overlap(r);
    if(area>best){best=area;index=page.index;}
  }
  return index;
}
function restoreView(view, previousPage) {
  const side=reader.translationView?.mode==='side', mode=side?'single':view?.readingMode||'single';
  workspace.readingMode(mode);reader.setReadingMode(mode,side?false:view?.coverSingle);
  syncReadingModeControls();
  // The displayed size of a PDF point is pageScale × canvasScale × uiScale.
  // Only manual mode changes convert it; stored history/session scales are exact.
  const zoom = previousPage ? view.canvasScale * (previousPage.scale / reader.getPageScale(view.pageIndex)) : view?.canvasScale || 1;
  workspace.layout(); workspace.canvasZoom(zoom); reader.layout();
  if(view){reader.scrollToPage(view.pageIndex);restoreReadingAnchor(view, previousPage?.left);}
  reader.refresh();scheduleGeometry();
}
function restoreReadingAnchor(view, previousPageLeft) {
  const page=reader.getPageClientRect(view.pageIndex),box=readingBounds(workspace.viewport);
  if(!page)return;
  const top=workspace.viewport.scrollTop+(page.top-box.top+(view.offsetY||0)*page.height)/workspace.ratio();
  if(!reader.cleanGrid)workspace.reserveScrollTarget(top);
  const left = previousPageLeft === undefined ? (view.offsetX||0)*workspace.notesLayer.offsetWidth*workspace.canvasScale
    : workspace.viewport.scrollLeft + (page.left-previousPageLeft)/workspace.ratio();
  workspace.viewport.scrollTo({top,left,behavior:'instant'});
}
async function mountSessionView(session,view) {
  workspace.rotateView(session.rotation??0,false);rotationDial.show(workspace.rotation);
  workspace.setCleanLayout(!!view?.cleanReading,view?.cleanColumns,view?.cleanTight);
  workspace.sheet.toggleAttribute('data-hide-connectors',view?.showConnectors===false);
  workspace.setReference(view,outline.pinned);
  minimap.activate(view?.minimap);
  await reader.open({...session.doc,annotations:session.notes},{view:view||{},restoreAnchor:restoreReadingAnchor});
  tabCache.restoreMarks(session,reader);
  syncReadingModeControls();syncCanvasZoomControl();
  $('#page-number').value=reader.currentPage+1;
}
function activateTab(id) {
  if(!sessions.has(id))return openPdf({id});
  ++openIntent;
  tabRequest?.abort();
  const request = tabRequest = new AbortController();
  return enqueueNavigation(async()=>{
    try{return await performDocumentLoad({id},request.signal);}
    catch(error){if(!request.signal.aborted)throw error;}
    finally{if(tabRequest===request)tabRequest=null;}
  });
}
function loadDocument(requested) { ++openIntent;tabRequest?.abort();return enqueueNavigation(()=>performDocumentLoad(requested)); }
async function recoverDraft(session,signal) {
  const result=await drafts.read(session.doc.id,session.doc.openDrafts);
  if(signal?.aborted)return;
  session.recoveryDraft=result.recoveryDraft;session.recoveryDrafts=result.recoveryDrafts||[];
  const draft=result.draft;
  if(!draft?.annotations)return;
  if(draft.saveAttempt){
    const attemptSnapshot=documentSnapshot(draft.saveAttempt.annotations,draft.saveAttempt.aiHistory);
    if(session.doc.revision!==draft.revision && documentSnapshot(session.doc.annotations||[],session.doc.aiHistory)===attemptSnapshot)draft.revision=session.doc.revision;
    if(session.doc.revision===draft.revision)delete draft.saveAttempt;
  }
  const {notes:restored,aiHistory}=await hydrateNotes({...session.doc,annotations:draft.annotations,aiHistory:draft.aiHistory},signal);
  if(signal?.aborted)return;
  if(documentSnapshot(restored,aiHistory)===session.savedSnapshot){await drafts.write(session,null);return;}
  if(draft.revision!==session.doc.revision){session.recoveryDraft=draft;await drafts.write(session,null);toast('检测到旧版本草稿，可下载后核对。',true);return;}
  if(signal)await waitForOpenUI(signal);
  const answer=await choose('恢复未保存的草稿？',`${session.doc.name} 的未保存内容尚未写入 PDF 旁。`,[['restore','恢复草稿',true],['discard','丢弃草稿'],['cancel','暂不恢复']],{signal});
  if(signal?.aborted)return;
  if(answer==='restore'){
    session.notes=restored;session.aiHistory=aiHistory||emptyAiHistory();session.history.reset(restored);
    if(draft.saveAttempt){session.saveAttempt=draft.saveAttempt;session.saveUncertain=true;}
    retainDraft(session);
  } else if(answer==='discard'){await drafts.write(session,null);}
  else{session.recoveryDraft=draft;await drafts.write(session,null);}
}
async function visitDocument(doc, reopened) {
  // Acknowledge the new layout only after the reader has successfully opened.
  const body=doc.cardDisplayVersion>=CARD_DISPLAY_VERSION ? {} : {cardDisplayVersion:CARD_DISPLAY_VERSION};
  if(reopened||doc.revealOnVisit)body.reopened=true;
  const visit=await api(`/api/documents/${doc.id}/visit`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  doc.cardDisplayVersion=visit.cardDisplayVersion;
  delete doc.revealOnVisit;
}
function queueVisit(doc, reopened) {
  visitQueue=visitQueue.then(()=>visitDocument(doc,reopened)).catch(showError);
}
function prepareWidthRepair(session) {
  session.widthRepair?.dispose();
  const reference = session.viewState?.layoutReference || layoutReference(session.doc.viewState,
    outline.pinned ? (settings.outlineWidth || 260) : 0);
  session.widthRepair=createWidthRepair(session,{
    cache:entries=>api('/api/documents/'+session.doc.id+'/card-width-checks',
      {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({entries})}),
    active:()=>state===session&&!switchingDocument&&!session.closing,
    blocked:()=>syncReadOnly(session)||session.saving||session.saveUncertain||session.saveAttempt||session.editSession||
      (state===session&&(cancelCardGesture||dragState||boardSelection?.busy||reader.gesture||workspace.cameraActive))||
      aiBatches.scopes(session).some(scope=>scope.state==='editing'),
    busyIds:()=>[session.editSession?.id,...(state===session?[dragState?.id,cancelCardGesture&&state.selected]:[])].filter(Boolean),
    currentPage:()=>state===session?reader.currentPage:session.viewState?.pageIndex||0,
    reference:()=>session===state ? workspace.layoutReference : reference,
    apply:decisions=>{
      if(!decisions.size||syncReadOnly(session))return;
      const baseline=applyWidthRepairs(session,decisions,note=>{if(state===session)queueObjectLayout(note);});
      if(baseline)session.savedSnapshot=documentSnapshot(session.savedNotes,session.savedAiHistory);
      if(sessionDirty(session))retainDraft(session);
      if(state===session)refreshSaveStatus();
    },
    onError:error=>console.warn('批注宽度检查未完成',error)
  });
}
async function sessionFromDocument(doc,signal) {
  if(signal?.aborted)return null;
  const hydrated=await hydrateNotes(doc,signal);
  if(signal?.aborted)return null;
  const session=createSession(settings.defaultColor);
  session.outline=doc.openOutline;
  delete doc.openOutline;
  session.doc=doc;session.notes=hydrated.notes;session.needsUpgrade=doc.notesVersion!==SIDECAR_VERSION||hydrated.migrated;
  session.savedNotes=structuredClone(session.notes);loadAiBaseline(session,hydrated);
  session.history.reset(session.notes);session.viewState=doc.viewState;
  const remembered=session.viewState?.highlightDefaults;
  if(remembered)session.viewState.highlightDefaults={
    style:Object.hasOwn(LEAF_STYLES,remembered.style)?remembered.style:'light',
    color:settings.colors.includes(remembered.color)?remembered.color:settings.defaultColor,
  };
  await noteSync.attach(session);
  if(!session.syncLocked&&!signal?.aborted)await recoverDraft(session,signal);
  delete doc.openDrafts;
  if(signal?.aborted)return null;
  prepareWidthRepair(session);
  return session;
}
async function performDocumentLoad(requested,signal,reopened=false) {
  if(signal?.aborted)return false;
  const existing=sessions.get(requested.id);
  if(existing && requested.sourcePath && requested.sourcePath!==existing.doc.sourcePath){
    Object.assign(existing.doc,{name:requested.name,sourcePath:requested.sourcePath,notesPath:requested.notesPath});
    renderTabs();
  }
  if(state.doc?.id===requested.id){queueVisit(state.doc,reopened);return;}
  let session=sessions.get(requested.id);
  if(!session){
    if(composing){toast('请先完成当前输入。');return false;}
    if(state.editor && !closeEditor())return false;
    const doc=Array.isArray(requested.pages)&&Array.isArray(requested.annotations)?requested:
      await api(`/api/documents/${encodeURIComponent(requested.id)}`,{signal});
    session=await sessionFromDocument(doc,signal);
  }
  if(signal?.aborted)return false;
  if(!session.outline)session.outline=(await api(`/api/documents/${session.doc.id}/outline`,{signal})).items;
  // Deliver the previous camera's cancellation to observers before reusing its DOM.
  if(signal?.aborted || !await leaveActiveView())return false;
  try{
    if(signal?.aborted)return false;
    sessions.set(session.doc.id,session);
    releaseView({selectionCleared:true});state=session;history=session.history;shell.showDocument();workspace.layout();renderTabs(undefined,{switchView:true});
    outline.showDocument(session.doc.id,session.outline,session.viewState?.outlineExpanded || []);
    $('#welcome').hidden=true;
    $('#page-total').textContent=`/ ${session.doc.pageCount}`;$('#page-number').max=session.doc.pageCount;
    await mountSessionView(session,session.viewState);
    translations.activate(session);
    scheduleOutlinePosition();renderCards();images.select(null);setTool(session.tool);setPenWidth(session.penWidth);syncInkSettings();
    ocr.activate(session);
    queueVisit(session.doc,reopened);
    refreshSaveStatus(undefined,{switchView:true});updateCounts();updateDocumentInfo();scheduleGeometry();$('#library-dialog').close();
  }finally{
    switchingDocument=false;
    if(state.doc){readingHistory.activate();pdfSearch.activate();scheduleOutlinePosition();state.widthRepair?.start();}
    if(state===session)noteSync.mounted(session);
  }
}
async function applyBookxDocument(payload, context = {}) {
  return enqueueNavigation(async()=>{
    const documentId=payload.document.id;
    let session=sessions.get(documentId),fresh=!session;
    if(session===state&&!closeEditor())throw new Error('请先完成当前批注编辑。');
    if(!session){
      session=await sessionFromDocument(await api(`/api/documents/${documentId}`));
    }
    if(syncReadOnly(session))throw new Error('请先完成笔记同步冲突处理。');
    await Promise.allSettled([...session.pendingUploads]);
    const converted=normalizeBookxNotes(payload.annotations);
    for(let attempt=0;attempt<5;attempt++){
      const before=semanticSnapshot(session.notes);
      const existing=new Map(session.notes.map(note=>[note.id,note])), incoming=[];
      for(const note of session.notes)if(note.cardOrigin)existing.set(note.cardOrigin.id,{importSource:note.cardOrigin.importSource});
      let skipped=0,changed=0;
      for(const note of structuredClone(converted)){
        const previous=existing.get(note.id);
        if(previous){skipped++;if(previous.importSource?.hash!==note.importSource?.hash)changed++;}
        else{incoming.push(note);existing.set(note.id,note);}
      }
      await placeBookxCards(session.doc,incoming,session.notes,workspace.measureViewportWidth({pinned:outline.pinned,view:session.viewState||{}}),session.viewState||{});
      const all=[...session.notes,...incoming];
      // Validate before committing, then recheck the snapshot: a previously
      // started image operation can finish while the validation is in flight.
      await api(`/api/documents/${documentId}/draft/validate`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({annotations:all})});
      if(before!==semanticSnapshot(session.notes))continue;
      session.notes=all;
      if(fresh)sessions.set(documentId,session);
      const issues=changed?[{message:`${changed} 个已有项目的来源已变化；已保留当前修改，没有覆盖。`}]:[];
      if(incoming.length){
        session.history.commit(all,context.jobId ? `bookx:${context.jobId}` : null);
        // The document is already committed in memory. A recovery-file failure
        // must be reported as such, not as a failed or replayable import.
        await retainDraft(session).catch(error=>issues.push({message:`已加入文档，但恢复草稿写入失败：${error.message}。请保留窗口并按 Ctrl+S 保存。`}));
      }
      if(session===state){renderCards();reader.setAnnotations(session.notes);updateCounts();scheduleGeometry();}
      refreshSaveStatus();
      return {added:incoming.length,skipped,changed,issues};
    }
    throw new Error('文档仍有操作正在完成，本次迁移未加入；请稍后重新迁移。');
  });
}
const bookxImport=createBookxImport({api,pick,onDocument:applyBookxDocument,onError:showError,beforeOpen:clearSelection});
$('#bookx-import-button').addEventListener('click',()=>bookxImport.open());

async function closeTab(id) {
  const session=sessions.get(id);
  if(!session||session.closing||session.closePending)return;
  session.closePending=true;
  try{
    // Reload uses the navigation queue too. Await it before joining that queue,
    // and prevent the status poll from starting another apply in the meantime.
    if(session.syncOperation){
      toast('同步处理结束后会自动关闭此标签。');
      await Promise.allSettled([session.syncOperation]);
    }
    return await enqueueNavigation(async()=>{
    if(sessions.get(id)!==session)return;
    const wasActive=session===state;
    try{
    await Promise.allSettled([ocr.refresh(session),translations.refresh(session)]);
    const warning=taskWarning(session);
    if(noteSync.auto(session)&&!session.syncLocked&&!warning){
      if(session===state&&!clearSelection())return;
      await Promise.all([...session.pendingUploads]);
      if(sessionDirty(session)||session.saving||session.saveUncertain||session.conflict)await saveNow(session);
    }else if(!session.syncLocked&&!await confirmLeave(session,warning))return;
    session.closing=true;
    if(session.draftError)await retainDraft(session);
    await drafts.flush(id);
    await ocr.pause(session);await translations.close(session);ocr.forget(session);
    await noteSync.close(session);
    if(session===state){captureView();await persistView().catch(()=>{});releaseView();state=createSession(settings.defaultColor);history=state.history;}
    else await viewQueues.get(id)?.catch(()=>{});
    viewQueues.delete(id);
    session.widthRepair?.dispose();
    tabCache.forget(session);reader.tabPreviews.forget(id);sessions.delete(id);closedLastTab=!sessions.size;renderTabs();
    }finally{session.closing=false;}
    if(wasActive){const next=[...sessions.values()].at(-1);if(next)await performDocumentLoad(next.doc);else await performHome();}
    });
  }finally{session.closePending=false;}
}
function loadAiBaseline(s,doc){
  s.aiHistory=structuredClone(doc.aiHistory||emptyAiHistory());s.savedAiHistory=structuredClone(s.aiHistory);
  s.savedSnapshot=documentSnapshot(s.savedNotes,s.savedAiHistory);
  s.onAiOwnership=ids=>{
    if(s!==state)return;
    for(const id of ids){
      const note=s.notes.find(n=>n.id===id),owned=note?.ai===true;
      cards.get(id)?.classList.toggle('ai-note',owned);
      positionLinks?.node(id)?.classList.toggle('ai-note',owned);
      if(note?.type==='image')images.node(id)?.classList.toggle('ai-note',owned);
      if(note?.type==='ink')reader.renderInkChanges(new Map([[id,note]]));
      const layer=reader.pages[note?.pageIndex]?.marks;
      for(const mark of layer?.querySelectorAll('.pdf-mark[data-id="'+CSS.escape(id)+'"]')||[])mark.classList.toggle('ai-mark',owned);
    }
  };
}
async function resolvePdfPath(path, documentId, read, signal) {
  const result=await read(documentId?{path,documentId}:{path,checkMoves:true});
  if(!result.relocationCandidates)return result;
  await waitForOpenUI(signal);
  const picked=await choose('这份 PDF 是从哪个位置移来的？','保留旧标签的阅读位置和草稿，或将它作为独立副本打开。',
    [...result.relocationCandidates.map(doc=>[doc.id,doc.sourcePath]),['new','作为独立副本打开'],['cancel','取消']],{signal});
  if(picked==='cancel')return null;
  return read(picked==='new'?{path}:{path,documentId:picked});
}
async function waitForOpenUI(signal) {
  while(!signal.aborted && openUIBlocked())await pauseWhileOpening(100,signal);
  signal.throwIfAborted();
}
function pathKey(path) {
  const normalized=path.replaceAll('\\','/');
  return window.pdfNoterLinux?normalized:normalized.toLowerCase();
}
// Scanning, reading notes and waiting for user decisions never own the camera
// queue. Only the final tab insertion and visible session swap are serialized.
async function openPdf({path,id,documentId,restore,explorer=false}) {
  const intent=restore?.intent ?? ++openIntent;
  const recent=id && recentDocuments.find(item=>item.id===id);
  const key=path||recent?.sourcePath ? pathKey(path||recent.sourcePath) : id;
  const live=id?sessions.get(id):explorer && [...sessions.values()].find(s=>s.doc.sourcePath && pathKey(s.doc.sourcePath)===key);
  const name=recent?.name || path?.split(/[\\/]/).at(-1);
  const ready=live || await pdfOpens.add(key,name,async(signal,read)=>{
    const doc=id ? await read({recentId:id}) : await resolvePdfPath(path,documentId,read,signal);
    if(!doc || signal.aborted)return null;
    if(doc.missing||doc.needsRelink)throw new Error('请在最近打开的 PDF 中重新定位原文件。');
    await waitForOpenUI(signal);
    const existing=sessions.get(doc.id);
    if(existing){
      if(path && doc.sourcePath!==existing.doc.sourcePath){
        Object.assign(existing.doc,{name:doc.name,sourcePath:doc.sourcePath,notesPath:doc.notesPath});
        renderTabs();
      }
      return existing;
    }
    const session=await sessionFromDocument(doc,signal);
    if(!session)return null;
    try {
      await waitForOpenUI(signal);
      return await enqueueNavigation(()=>{
        if(signal.aborted||exitWorkflow.busy)return null;
        if(sessions.has(doc.id))return sessions.get(doc.id);
        sessions.set(doc.id,session);
        if(restore)orderRestoredTabs(restore.ids);
        renderTabs();
        return session;
      });
    } finally {
      if(sessions.get(doc.id)!==session)session.widthRepair?.dispose();
    }
  });
  if(!ready || intent!==openIntent || (restore && restore.activeId!==id))return;
  tabRequest?.abort();
  return enqueueNavigation(()=>{
    if(intent!==openIntent||sessions.get(ready.doc.id)!==ready||exitWorkflow.busy)return;
    return performDocumentLoad(ready.doc,undefined,!!path);
  });
}
async function openPath(path, documentId) {
  if(!path)return;
  try{await openPdf({path,documentId});}
  catch(error){showError(error);refreshSaveStatus();}
}
async function pick(kind, name = '') {
  const requestPicker=()=>window.pdfNoterLinux ? window.pdfNoterLinux.pick(kind,name) :
    api('/api/pick',{method:'POST',timeoutMs:610000,headers:{'Content-Type':'application/json'},body:JSON.stringify({kind,name})});
  if(kind==='screen-color'||kind==='choose-color'||kind==='save-copy'){
    if(pickerActive)return {cancelled:true};
    pickerActive=true;
    try{return await requestPicker();}
    finally{pickerActive=false;}
  }
  annotationRelink?.cancel();
  if (pickerActive) return {path:null, cancelled:true};
  if(!closeEditor())return {path:null,cancelled:true};
  contextMenu.hide();highlightControls?.cancel();highlightControls?.hidePicker();inkTool.reset();cancelCardGesture?.();images.cancel();regions.cancel();reader.cancelGesture();workspace.cancelPan();
  const focus=document.activeElement,overlay=$('#native-picker-overlay');
  pickerActive = true;
  overlay.showModal();
  try { return await requestPicker(); }
  finally { pickerActive = false;overlay.close();if(focus?.isConnected)focus.focus({preventScroll:true}); }
}
$('#native-picker-overlay').addEventListener('cancel',event=>event.preventDefault());
configureColorSampler(async(initial)=>{
  try{
    if(window.__pdfNoterNativeExitReady && !window.pdfNoterLinux)return (await pick(initial?'choose-color':'screen-color',initial||'')).path;
    return (await new EyeDropper().open()).sRGBHex;
  }catch(error){if(error.name!=='AbortError')showError(error);return null;}
});
async function choosePdf(name = '', documentId) {
  try { const result = await pick('pdf', name); if (!result.cancelled) await openPath(result.path, documentId); }
  catch (error) { showError(error); }
}
function annotationCount() {return state.notes.filter(note=>!(note.type==='ink'&&note.inkOnly===true)).length;}
function updateCounts() {const count=annotationCount();$('#note-count').textContent=count;$('#notes-empty').hidden=count>0;updateDocumentInfo();}
function updateDocumentInfo() {
  const input=$('#page-number');input.disabled=!state.doc;
  const total=$('#page-total'),label=state.doc?`/ ${state.doc.pageCount}`:'/ —';
  if(total.textContent!==label)total.textContent=label;
  input.max=state.doc?.pageCount||1;
  if(document.activeElement!==input)input.value=state.doc?reader.currentPage+1:1;
}

function setTool(tool) {
  if(syncReadOnly(state))tool='select';
  boardSelection?.reset();
  if(reader.cleanReading)tool='select';
  annotationRelink?.cancel();
  inkTool?.reset();
  highlightControls?.cancel();highlightControls?.hidePicker();
  state.tool = tool; reader.setTool(tool); syncToolColor();
  // Tab activation already cleared the outgoing selection. Reading it again
  // here forces a layout of every card before the geometry pass sizes them.
  dismissTextSelection(!switchingDocument);
  refreshImageCursor();
  highlightControls?.render();
  document.querySelectorAll('button[data-tool]').forEach(button => { const active = button.dataset.tool === tool; button.classList.toggle('active', active); button.setAttribute('aria-pressed', String(active)); });
  const hints = { select: '拖选原文添加批注。批注页向下框选完整控件，向上框选相交控件。Shift 点选增减成员，Shift 框选追加，按住 Alt 转为减选', region: '在页面拖出一个矩形，为这个区域添加批注', pen: '自由绘画 (B) · 按住 Shift 连续点击画折线，松开完成 · 水平／垂直轻微吸附 · Esc 取消', image: '点击原文或批注页，再选择本地图片 (I)',eraser:'擦除手绘笔迹 · 对象擦整笔，像素擦局部 · Ctrl+Z 撤销' };
  const activeButton=document.querySelector(`button[data-tool="${tool}"]`);if(activeButton)activeButton.title=hints[tool];
  $('#eraser-settings').hidden=tool!=='eraser';
}
function syncInkSettings() {
  $('#pen-create-note').checked=state.penCreateNote;
  $('#eraser-mode').value=state.eraserMode;
  $('#eraser-diameter').value=state.eraserDiameter;$('#eraser-diameter-value').value=state.eraserDiameter;
}
function setEraserDiameter(value) {
  inkTool.cancel();
  state.eraserDiameter=Math.max(1,Math.min(100,Math.round(Number(value)||20)));
  syncInkSettings();inkTool.showPreview();
}
$('#pen-create-note').addEventListener('change',event=>{state.penCreateNote=event.target.checked;});
$('#eraser-mode').addEventListener('change',event=>{inkTool.reset();state.eraserMode=event.target.value;});
$('#eraser-diameter').addEventListener('input',event=>setEraserDiameter(event.target.value));
$('#eraser-diameter-value').addEventListener('input',event=>{if(event.target.value)setEraserDiameter(event.target.value);});
$('#eraser-diameter-value').addEventListener('change',event=>setEraserDiameter(event.target.value));
function setPenWidth(value) {
  state.penWidth=Math.max(.5,Math.min(20,Math.round((Number(value)||2)*2)/2));
  reader.setPenWidth(state.penWidth);
  $('#pen-width').value=state.penWidth;$('#pen-width-value').value=state.penWidth;
}
$('#pen-width').addEventListener('input',event=>setPenWidth(event.target.value));
$('#pen-width-value').addEventListener('change',event=>setPenWidth(event.target.value));
// The document record holds PDF coordinates only. A browser range is temporary
// and is retained solely for native selection/copy across view-control focus.
function dismissTextSelection(clearNative = true) {
  reader?.cancelSelectionRead();
  cancelAnimationFrame(selectionPositionFrame);
  selectionPositionFrame = 0;
  const native = clearNative ? window.getSelection() : null;
  if (native?.rangeCount && reader?.stage.contains(native.anchorNode)) native.removeAllRanges();
  selectedRange = null;
  state.selection = null;
  selectionToolbar.hide();
}
function restoreNativeSelection() {
  if (!selectedRange || !state.selection || !reader.stage.contains(selectedRange.startContainer) || selectedRange.collapsed) return;
  const native = window.getSelection();
  if (native?.isCollapsed) { native.removeAllRanges(); native.addRange(selectedRange); }
}
function positionTextPopup() {
  const selection = state.selection;
  if (!selection || switchingDocument || reader.cleanReading || !autoSelectionPopup.checked) return;
  const page = reader.getPageClientRect(selection.pageIndex);
  if (!page) return;
  const view = reader.getViewportRect(workspace.viewport);
  const bounds = screenRect(view), fragment = screenRect(visibleAnchorRect(selection.rects, page, view, true));
  if (!fragment || !bounds.width || !bounds.height) return;
  const rect = {left:fragment.left, top:fragment.bottom + 9};
  if (selectionPopover.hidden) selectionToolbar.show({...highlightAppearance(), rect, bounds});
  else selectionToolbar.position(rect, bounds);
}
function scheduleSelectionPosition() {
  if (!state.selection || !autoSelectionPopup.checked || selectionPositionFrame) return;
  selectionPositionFrame = requestAnimationFrame(() => {
    selectionPositionFrame = 0;
    positionTextPopup();
  });
}
function showSelection(selection) {
  if (switchingDocument || !state.doc || reader.document?.id !== state.doc.id) return;
  if (!selection?.rects?.length || !selection.quote?.trim() || reader.isTranslatedPage(selection.pageIndex)) {
    dismissTextSelection(false); return;
  }
  state.selection = selection;
  const native = window.getSelection();
  selectedRange = native?.rangeCount ? native.getRangeAt(0).cloneRange() : null;
  annotationFocus.hideToolbar();
  positionTextPopup();
}
function applySelectionPreferences(preferences) {
  autoSelectionPopup.checked = preferences.autoSelectionPopup !== false;
  hideAnnotationPopup.checked = preferences.hideAnnotationPopup === true;
  const snap=preferences.alignmentSnap===true;
  $('#snap-toggle').setAttribute('aria-pressed',String(snap));
  $('#snap-toggle').classList.toggle('active',snap);
  dragAxis.setEnabled(snap);
  if (autoSelectionPopup.checked) positionTextPopup(); else selectionToolbar.hide();
  annotationFocus.render();
}
function onSelectionPreferenceChange() {
  const preferences = {autoSelectionPopup:autoSelectionPopup.checked, hideAnnotationPopup:hideAnnotationPopup.checked, alignmentSnap:$('#snap-toggle').getAttribute('aria-pressed')==='true'};
  const change = ++selectionPreferenceChange;
  restoreNativeSelection();
  applySelectionPreferences(preferences);
  // A late response to an earlier click must not win over the last choice.
  selectionPreferenceWrite = selectionPreferenceWrite.then(() => api('/api/preferences', {
    method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(preferences)
  })).catch(async error => {
    showError(error);
    try {
      const saved = await api('/api/preferences');
      if (change === selectionPreferenceChange) applySelectionPreferences(saved);
    } catch { /* Keep the visible choice until the service is reachable. */ }
  });
}
function makeNote(input) {
  const pageIndex = Math.max(0, Math.min(state.doc.pageCount - 1, input.pageIndex || 0));
  if (input.type === 'text') { const now=new Date().toISOString(); return {id:crypto.randomUUID(),type:'text',pageIndex,quote:'',comment:'',commentHtml:'',commentSource:'',color:state.color,style:'light',createdAt:now,updatedAt:now,...input}; }
  const rects = input.rects?.length ? input.rects : [[.15, .15, .4, .05]];
  const now = new Date().toISOString();
  if(input.type==='ink'&&input.inkOnly===true)return {id:crypto.randomUUID(),pageIndex,rects,quote:'',comment:'',commentHtml:'',commentSource:'',color:state.color,style:'light',createdAt:now,updatedAt:now,...input};
  // New cards stay beside their source. Crowded notes may overlap rather than
  // pushing a new editor/card far down the page before the user can place it.
  const y = rects[0][1] * state.doc.pages[pageIndex].height;
  return { id: crypto.randomUUID(), type: 'highlight', pageIndex, rects, quote: '', comment: '', commentHtml: '', commentSource: '', color: state.color, style: 'light', position: { x: 30, y }, createdAt: now, updatedAt: now, ...input };
}
function addNote(input, edit = true) {
  if (!state.doc || switchingDocument) return;
  if (!closeEditor()) return;
  const note = makeNote(input); state.notes.push(note);diagnostics.action('create',note.type==='highlight'?'source':note.type==='text'?'card':note.type);
  if(note.type==='ink'&&note.inkOnly===true){reader.annotations=state.notes;minimap?.view.changeNotes([note.pageIndex]);reader.renderInkChanges(new Map([[note.id,note]]));mutate();return note;}
  createCard(note); reader.setAnnotations(state.notes,[note.pageIndex],note); mutate(); layoutObjects([note]); selectNote(note.id, edit); return note;
}
function standaloneAt(target,point) {
  if (!state.doc || !target.closest('#canvas-sheet') || target.closest('.note-card,#annotation-composer,.image-object,.pdf-page')) return null;
  const hit=reader.notesHit(readingPointer(point).clientX,readingPointer(point).clientY); if (!hit) return null;
  const page=reader.getPageClientRect(hit.pageIndex),lane=reader.getNotesClientRect(hit.pageIndex);
  if (!page || readingPointer(point).clientY<page.top || readingPointer(point).clientY>page.bottom) return null;
  const scale=cardScale();
  return {type:'text',pageIndex:hit.pageIndex,position:{x:((readingPointer(point).clientX-lane.left)/scale)/cardModeScale(),y:(readingPointer(point).clientY-page.top)/scale/reader.getPageScale(hit.pageIndex)}};
}
function createStandalone(session,input) {
  if (!input || session!==state || !closeEditor()) return;
  const note=makeNote(input); state.selected=note.id;
  selectNote(note.id,true,note);
}
function createFromReader(input) {
  if (!state.doc || switchingDocument) return;
  dismissTextSelection();
  addNote({ color: state.color, ...input }, input.type !== 'ink'||input.inkOnly!==true);
  if (input.type === 'region') setTool('select');
}
function removeCard(id){
  const card=cards.get(id);
  if(card){cardPreviews.discard(card);card.remove();cards.delete(id);}
}
function renderCards(restoring=false) {
  if(reader.cleanReading)return;
  const remaining=new Set(cards.keys());
  if(restoring||switchingDocument||tabAnnotations.loading||!remaining.size)tabAnnotations.start(state,note=>
    note.type==='link'?!!positionLinks.node(note.id):note.type==='image'?!!images.node(note.id):cards.has(note.id));
  if(!remaining.size&&tabAnnotations.loading){scheduleGeometry();return;}
  for(const note of state.notes){
    const card=cards.get(note.id);
    if(!card){
      if(!tabAnnotations.pending(note))createCard(note,true);
      continue;
    }
    remaining.delete(note.id);
    const binding=cardBindings.get(card);
    binding.note=note;
    if(cardFields.some((key,i)=>binding.fields[i]!==note[key]))updateCard(note);
    card.classList.toggle('ai-note',!!note.ai);
    card.classList.toggle('selected',state.selected===note.id);
    card.classList.toggle('direct-target',state.selected===note.id&&state.selectedPart==='card');
  }
  for(const id of remaining)removeCard(id);
  scheduleGeometry();
}
function isCardControl(target) {
  // A rendered diagram has a contenteditable="false" wrapper around its SVG.
  return Boolean(target.closest('button,input,select,textarea,.card-resize-handle') ||
    target.closest('[contenteditable]')?.isContentEditable);
}
function createCard(note,deferSize=false) {
  if(reader.cleanReading)return null;
  if (note.type==='link'||!hasAnnotationContent(note)) return null;
  const cached=tabCache.take(state,note.id);
  if(cached){
    const binding=cardBindings.get(cached);
    if(binding.note===note&&cardFields.every((key,i)=>binding.fields[i]===note[key])){
      cached.classList.remove('selected','direct-target','board-selected','dragging');
      cached.classList.toggle('ai-current',note.ai===true&&currentAiMembers(state.aiHistory).has(note.id));
      draggedCardRelease.delete(cached);
      tabAnnotations.insert($('#cards'),cached,note);cards.set(note.id,cached);
      if(!deferSize)applyCardSize(note,cached);
      return cached;
    }
  }
  const card = createCardElement(icon); card.dataset.id = note.id;
  const binding={note,fields:[],sizeKey:null};cardBindings.set(card,binding);
  const mediaLayout=()=>{if(cards.get(note.id)!==card)return;cardPreviews.discard(card);binding.sizeKey=null;queueObjectLayout(binding.note);};
  card.addEventListener('load',mediaLayout,true);
  card.addEventListener('leafnote-flowchart-layout',mediaLayout);
  tabAnnotations.insert($('#cards'),card,note);cards.set(note.id, card);
  card.querySelector('.card-page').addEventListener('click', () => {
    const note=binding.note;
    if(note.type==='text')return;
    navigateToNote(note,{sourceOnly:true});
  });
  card.addEventListener('pointerdown',()=>draggedCardRelease.delete(card),true);
  card.addEventListener('click',event=>{
    if(draggedCardRelease.delete(card)){event.preventDefault();event.stopImmediatePropagation();}
  },true);
  card.addEventListener('dblclick', event => {
    if (!cardMetadata.stationary(event) || isCardControl(event.target) || event.target.closest('a[href],.card-drag-strip')) return;
    event.preventDefault();
    selectNote(note.id,true,null,'card',readingCaret(card.querySelector('.card-body'),event));
  });
  card.addEventListener('pointerdown', event => {
    if (event.button===0&&!isCardControl(event.target)) selectNote(note.id,false,null,'card');
  });
  card.querySelector('.card-drag-strip').addEventListener('pointerdown', event => startDrag(event, binding.note, card));
  updateCard(note);
  // The left edge and both left corners belong to the card's move strip.
  for (const direction of ['n','ne','e','se','s']) {
    const handle = document.createElement('span'); handle.className = `card-resize-handle resize-${direction}`; handle.dataset.direction = direction; handle.setAttribute('aria-label', `调整批注大小 ${direction}`);
    let stationary=false;
    handle.addEventListener('pointerdown',event=>resizeCard(event,binding.note,card,direction,dragged=>{if(dragged)stationary=false;}));
    handle.addEventListener('click',event=>{
      event.stopPropagation();
      if(stationary && event.detail>=2){stationary=false;fitCard(binding.note,card,direction);}
      else stationary=true;
    });
    handle.addEventListener('dblclick',event=>{event.preventDefault();event.stopPropagation();});card.append(handle);
  }
  cardMetadata.attach(card,()=>selectNote(note.id,true,null,'card'));if(!deferSize)applyCardSize(note, card); return card;
}
function updateCard(note) {
  const card = cards.get(note.id); if (!card) return;
  if (!hasAnnotationContent(note)) { removeCard(note.id); return; }
  cardPreviews.discard(card);
  card.style.setProperty('--mark', /^#[\da-f]{6}$/i.test(note.color || '') ? note.color : '#83c5a8');
  const bound=cardBindings.get(card);
  const bodyChanged=!bound.fields.length||cardFields.slice(-3).some((k,i)=>note[k]!==bound.fields[cardFields.length-3+i]);
  bound.note=note;bound.fields=cardFields.map(key=>note[key]);
  cardMetadata.close();setCardMetadata(card,note);
  card.classList.toggle('ai-current',note.ai===true && currentAiMembers(state.aiHistory).has(note.id));
  if(bodyChanged){bound.sizeKey=null;bound.contentReady=renderAnnotationContent(card.querySelector('.card-body'), note);}
  let asset = card.querySelector('.card-asset');
  if (note.assetId && note.type !== 'image') {
    if (!asset) { asset = document.createElement('img'); asset.className = 'card-asset'; asset.alt = '批注图片'; asset.addEventListener('load',()=>{if(cards.get(note.id)===card)queueObjectLayout(cardBindings.get(card).note);}); card.querySelector('.card-scroll').append(asset); }
    const url = `/api/assets/${encodeURIComponent(note.assetId)}`; if (asset.getAttribute('src') !== url) asset.src = url;
  } else asset?.remove();
}
function sourceRects(note) {
  if(note.type==='text'||note.type==='link')return [];
  if(note.type==='image') {
    const image=images?.node(note.id);
    return image?[readingBounds(image)]:[];
  }
  const page=reader.getPageClientRect(note.pageIndex);if(!page)return [];
  const surface=reader.pages[note.pageIndex];
  const marks=surface?.el?.isConnected&&surface.el.hasAttribute('data-render-window')?surface.marks.querySelectorAll('.pdf-mark[data-id="'+CSS.escape(note.id)+'"]'):[];
  if(marks.length)return Array.from(marks,mark=>readingBounds(mark));
  return (note.rects||[]).map(([x,y,w,h])=>({left:page.left+x*page.width,top:page.top+y*page.height,right:page.left+(x+w)*page.width,bottom:page.top+(y+h)*page.height,width:w*page.width,height:h*page.height}));
}
function selectNote(id, edit = false, pending = null, part = null, caret = null) {
  if(syncReadOnly(state))edit=false;
  if(reader.cleanReading)return;
  boardSelection?.reset();
  annotationRelink?.cancel();
  if (switchingDocument) return;
  const note=state.notes.find(item=>item.id===id)||pending;if(note?.type==='ink'&&note.inkOnly===true)return;
  noteNavigation.cancel();
  highlightControls?.cancel();highlightControls?.hidePicker();
  dismissTextSelection();
  return workspace.preserveScroll(()=>selectNoteInPlace(id,edit,pending,part,caret));
}
function linkedSource(note) {
  return note?.type==='link'?linkSources.get(note.id):null;
}
function paintSelection(note,selected){
  if(!note)return;
  const card=cards.get(note.id),part=state.selectedPart,source=linkedSource(note)||note;
  card?.classList.toggle('selected',selected);card?.classList.toggle('direct-target',selected&&part==='card');
  if(selected&&card)card.style.setProperty('--card-focus-unit',cardFocusUnit(note));
  images?.select(selected?source.id:null,selected&&part==='image');
  positionLinks?.highlight(note.positionLinkId||note.id,selected,selected&&part==='link');
  const path=connectorNodes.get(source.id);
  path?.classList.toggle('selected',selected);
  setRaisedConnector(selected&&!boardSelection?.active?path:null);
}
function selectNoteInPlace(id, edit, pending, part, caret) {
  const note = state.notes.find(item => item.id === id) || pending; if (!note||(note.type==='ink'&&note.inkOnly===true)) return;
  tabAnnotations.ensure(id);
  if(note.positionLinkId)tabAnnotations.ensure(note.positionLinkId);
  const previous=state.notes.find(n=>n.id===state.selected);
  part ||= note.type==='image'?'image':note.type==='link'?'link':note.type==='text'||edit?'card':'source';
  if(id!==state.selected||part!==state.selectedPart){resetAnnotationKeys();finishNudge();if(id!==state.selected&&!closeEditor())return;}
  paintSelection(previous,false);
  state.selected=id;state.selectedPart=part;
  paintSelection(note,true);
  if(!edit&&!workspace.viewport.contains(document.activeElement))workspace.viewport.focus({preventScroll:true});
  if(note.type==='link'){annotationFocus.render();highlightControls.render();regions?.render();return;}
  if (edit && !state.editor) {
    const card = cards.get(id), scroll = card?.querySelector('.card-scroll');
    const bodyViewport=readingBodyViewport(scroll),hadScroll=bodyViewport?.overflowing??false;
    // Preserve any space the user left beyond the fitted height.
    const extraHeight=card && !hadScroll && note.cardSize?.autoHeight===false
      ? Math.max(0,note.cardSize.height-measureFittedCardHeight(card,getCardMinimumSize(card).height)/reader.getSinglePageScale(cardPageIndex(note))) : 0;
    state.editSession = {id, pending, before:semanticSnapshot([note]), hadCard:!!card, extraHeight,zoomLevel:cardZoomLevel(note),bodyWidth:card?.offsetWidth,
      openingText:[note.comment,note.commentHtml,note.commentSource], initialSize:note.cardSize&&{...note.cardSize}, hadScroll, ...(card?referenceCardSize(card,note):{width:0,height:0})};
    if(note.ai) state.editSession.aiCheckpoint=state.editSession.aiOriginal=structuredClone(note);
    const composer = document.createElement('div'); composer.id = 'annotation-composer'; composer.dataset.noteId=id; $('#notes-board').append(composer);
    state.editor = createAnnotationEditor(composer, { workspace, getResizeBounds:()=>reader.getNotesClientRect(cardPageIndex(note)),
      palette:settings.colors, bodyViewport, onChange: updateContent, onCardZoom:setEditorCardZoom, onDelete: id=>deleteControls([{id,part:'card'}]), onClose: clearSelection, onError: showError, onResize:()=>queueObjectLayout(note),
      onLocate:id=>{const note=state.notes.find(item=>item.id===id);if(note)navigateToNote(note,{sourceOnly:true,fromEditor:true});},
      readExplorerFiles:readExplorerClipboard, onPending:pending=>trackImageUpload(state,pending) });
    reader.translation.suspendEditorAlt();
    state.editor.edit(note);
    layoutObjects([note]);
    state.editor.focus(); state.editor.restoreOpeningScroll(caret);
  }
  annotationFocus.render();highlightControls?.render();regions?.render();
}
function adoptAiNote(session,id) {
  if (session!==state || switchingDocument || !session.notes.some(n=>n.id===id && n.ai)) return;
  if (session.editor && !closeEditor()) return;
  if (!session.notes.some(n=>n.id===id && n.ai)) return;
  session.history.commit(session.notes,null,{adopt:[id]});
  retainDraft(session);
  refreshSaveStatus();
  toast('已转为普通批注');
}
function deleteControls(targets) {
  if(switchingDocument||!clearSelection())return;
  const before=state.notes, result=removeBoardControls(before,targets,captureCardLayout);
  if(!result.count)return;
  state.notes=result.notes;
  mutate();
  renderCards();reader.setAnnotations(state.notes,changedMarkPages(before,state.notes));
  scheduleGeometry();
  const session=state,generation=session.editGeneration,after=session.notes;
  const notice=toast(uiText('已删除 {0} 个控件',result.count));
  const undo=document.createElement('button');undo.className='undo-delete';undo.textContent='撤销删除';
  undo.addEventListener('click',()=>{
    if(state===session&&!state.editSession&&state.editGeneration===generation&&state.notes===after)undoDocument();
  });
  notice.append(undo);
}
function deleteNote(id) {
  if (switchingDocument) return;
  if(!state.notes.some(item=>item.id===id)){if(state.editSession?.pending?.id===id)clearSelection();return;}
  // Cancel pointer previews before removing the record, so a late release
  // cannot recreate it or append a second history operation.
  if(!clearSelection())return;
  const removed = state.notes.find(item => item.id === id), documentId = state.doc?.id;
  if(!removed)return;
  const detached=state.notes.filter(item=>item.positionLinkId===id);
  for(const item of detached)delete item.positionLinkId;
  state.notes = state.notes.filter(item => item.id !== id); removeCard(id);
  const changedPages=new Set([removed.pageIndex,...detached.map(note=>note.pageIndex)]);
  reader.setAnnotations(state.notes,changedPages);mutate();scheduleGeometry();
  const notice = toast('批注已删除');
  const undo = document.createElement('button'); undo.className = 'undo-delete'; undo.textContent = '撤销删除';
  undo.addEventListener('click', () => {
    const occupied=new Set(state.notes.flatMap(annotationIds));
    if (state.doc?.id !== documentId || annotationIds(removed).some(value=>occupied.has(value))) return;
    const restored={...removed};
    if(restored.positionLinkId && (!state.notes.some(n=>n.type==='link'&&n.id===restored.positionLinkId)||state.notes.some(n=>n.positionLinkId===restored.positionLinkId)))delete restored.positionLinkId;
    state.notes.push(restored);
    for(const prior of detached){
      const n=state.notes.find(item=>item.id===prior.id);
      if(n&&!n.positionLinkId&&!hasAnnotationContent(n))n.positionLinkId=id;
    }
    if(removed.ai) history.commit(state.notes,null,{restore:[removed.id]});
    renderCards();reader.setAnnotations(state.notes,changedPages);mutate();scheduleGeometry();toast('批注已恢复');
  });
  notice.append(undo);
}
function detachHighlight(id) {
  if(switchingDocument)return;
  const original=state.notes.find(note=>note.id===id);
  if(!canRelinkMark(original))return;
  if(original.positionLinkId){
    if(!clearSelection())return;
    delete original.positionLinkId;original.updatedAt=new Date().toISOString();
    mutate();layoutCards();selectNote(id);toast('已断开链接，原文标记与链接控件均已保留');return;
  }
  tabAnnotations.ensure(id);
  if(!hasAnnotationContent(original)||!cards.has(id))return;
  workspace.preserveScroll(()=>{
    if(!clearSelection())return;
    const note=state.notes.find(item=>item.id===id),card=cards.get(id);
    if(!note||!card)return;
    const captured=captureCardLayout(note);
    const result=unlinkHighlight(state.notes,{id,card:{...captured,position:note.position||captured.position},createId:()=>crypto.randomUUID()});
    if(!result)return;
    const text=result.notes.find(item=>item.id===result.captionId);
    const scrollTop=card.querySelector('.card-scroll').scrollTop;
    state.notes=result.notes;
    // Card event handlers capture their note record, so bind a new card to the
    // text object while preserving its visible size, position and scroll.
    removeCard(id);const replacement=createCard(text);
    finishTransferredCard(text.id,captured);
    reader.setAnnotations(state.notes);mutate();layoutCards();selectNote(text.id);
    replacement.querySelector('.card-scroll').scrollTop=scrollTop;
    toast('已断开链接，原文标记和批注框均已保留 · Ctrl+Z 撤销');
  });
}
function cardBoundsAt(note,card,left,top) {
  const lane=cardLane(note);
  const bounds=boardControlLimits({left:lane.x,right:lane.x+lane.width,top:lane.y,bottom:lane.y+lane.height},cardWidth(card));
  return {left:Math.max(bounds.left,Math.min(bounds.right,left)),top:Math.max(bounds.top,Math.min(bounds.bottom,top))};
}
function startDrag(event,note,card) {
  if(switchingDocument||event.button!==0||event.target.closest('button')||!closeEditor())return;
  event.preventDefault();
  const header=event.currentTarget,session=state,origin=boardTransform(workspace),
    left=parseFloat(card.style.left)||0,top=parseFloat(card.style.top)||0;
  let point=event,frame=0,last={left,top};
  dragState={id:note.id};const axis=dragAxis(event,queue,[card]);
  const untrack=workspace.trackObjectDrag(event,move,end);
  header.setPointerCapture(event.pointerId);card.classList.add('dragging');
  function paint(){
    frame=0;if(session!==state)return;
    const delta=boardDragDelta(event,point,origin,boardTransform(workspace));
    if(Math.abs(delta.x)<.001&&Math.abs(delta.y)<.001)last={left,top};
    else last=cardBoundsAt(note,card,left+delta.x,top+delta.y);
    card.style.left=last.left+'px';card.style.top=last.top+'px';previewObject(note);
  }
  function queue(p){point=p;if(!frame)frame=requestAnimationFrame(paint);}
  function move(e){if(e.pointerId===event.pointerId)queue(axis.point(e));}
  function end(e){
    if(e&&e.pointerId!==event.pointerId)return;
    const commit=e?.type==='pointerup'&&session===state;
    cancelAnimationFrame(frame);if(commit){point=axis.point(e);paint();}
    untrack();axis.close();dragState=null;cancelCardGesture=null;card.classList.remove('dragging');
    header.removeEventListener('pointermove',move);header.removeEventListener('pointerup',end);
    header.removeEventListener('pointercancel',end);header.removeEventListener('lostpointercapture',end);
    if(header.hasPointerCapture(event.pointerId))header.releasePointerCapture(event.pointerId);
    if(commit&&(Math.abs(last.left-left)>.001||Math.abs(last.top-top)>.001)){
      draggedCardRelease.add(card);storeCardPosition(note,last.left,last.top);
      note.updatedAt=new Date().toISOString();mutate();queueObjectLayout(note);
    }else{card.style.left=left+'px';card.style.top=top+'px';previewObject(note);}
  }
  cancelCardGesture=()=>end(null);
  header.addEventListener('pointermove',move);header.addEventListener('pointerup',end);
  header.addEventListener('pointercancel',end);header.addEventListener('lostpointercapture',end);
}
function startBoardMove(members){
  const session=state,origin=boardTransform(workspace),s=origin.scale;
  // The same selection can span several gestures. A previous move may have
  // reanchored an image or link to a new page of the continuous notes lane.
  const entries=members.map(({node,note,part})=>({node,note,part,
    page:part==='card'?cardPageIndex(note):note.pageIndex,box:readingBounds(node)}));
  const lane=reader.getNotesClientRect(entries[0].page);
  const byNote=new Map(), connectors=new Map();
  const localLane={x:0,width:lane.width/s};
  const usable=room=>room>s/64?room:0; // Ignore a residual CSS layout subpixel.
  let minX=-Infinity,maxX=Infinity,minY=-Infinity,maxY=Infinity;
  for(const entry of entries){
    const {node,note,part,box}=entry;
    let leftRoom=box.left-lane.left,rightRoom=lane.right-box.right;
    let topRoom=box.top-lane.top,bottomRoom=lane.bottom-box.bottom;
    if(part==='card'){
      // Layout clamps the rounded card width before scaling. Its painted
      // right edge can leave a fraction of a pixel even at that hard limit.
      const width=cardWidth(node),left=cardLeft(note,width,localLane);
      leftRoom=(left-BOARD_SIDE_MARGIN)*s;
      rightRoom=(localLane.width-width-BOARD_SIDE_MARGIN-left)*s;
    }else if(part==='link'){
      const bounds=boardControlLimits(lane,box.width,s);
      leftRoom=Math.min(leftRoom,box.left-bounds.left);
      rightRoom=Math.min(rightRoom,bounds.right-box.left);
      topRoom=Math.min(topRoom,box.top-bounds.top);
      bottomRoom=Math.min(bottomRoom,bounds.bottom-box.top);
    }
    Object.assign(entry,{minX:-usable(leftRoom),maxX:usable(rightRoom),minY:-usable(topRoom),maxY:usable(bottomRoom)});
    minX=Math.max(minX,entry.minX);maxX=Math.min(maxX,entry.maxX);
    minY=Math.max(minY,entry.minY);maxY=Math.min(maxY,entry.maxY);
    const source=linkedSource(note)||note,item=connectorGeometry.get(source.id);
    if(item?.card===node)connectors.set(source.id,item);
  }
  const bounds=boardEnvelope(entries.map(e=>e.box));
  let dx=0,dy=0;
  function translated(x,y){
    const nextX=Math.max(minX,Math.min(maxX,x)),nextY=Math.max(minY,Math.min(maxY,y));
    if(nextX===dx&&nextY===dy)return {x:dx,y:dy};
    dx=nextX;dy=nextY;
    const u=dx/s,v=dy/s;
    for(const {node} of entries)node.style.translate=u+'px '+v+'px';
    for(const [id,item] of connectors){
      const b=item.box;
      connectorGeometry.set(id,{...item,box:{left:b.left+u,right:b.right+u,top:b.top+v,bottom:b.bottom+v},start:{x:item.start.x+u,y:item.start.y+v}});
    }
    if(connectors.size)updateConnectorVisibility(false,[...connectors.keys()]);
    return {x:dx,y:dy};
  }
  function finish(cancel,offsets){
    for(const {node} of entries)node.style.translate='';
    for(const [id,item] of connectors)connectorGeometry.set(id,item);
    if(session!==state)return;
    const live=new Set(state.notes);
    if(cancel||(!dx&&!dy&&!offsets)||entries.some(e=>!e.node.isConnected||!live.has(e.note))){
      if(connectors.size)updateConnectorVisibility(false,[...connectors.keys()]);
      return;
    }
    const nowView=boardTransform(workspace),factor=nowView.scale/s;
    for(const [i,{note,node,box,part,page}] of entries.entries()){
      const delta=offsets?.[i]??{x:dx,y:dy};
      const {x:moveX,y:moveY}=delta;
      if(!moveX&&!moveY)continue;
      const patch=byNote.get(note)??{};
      byNote.set(note,patch);
      const left=nowView.left+(box.left-origin.left+moveX)*factor,
        top=nowView.top+(box.top-origin.top+moveY)*factor;
      if(part==='card'){
        const old={...note};
        storeCardPosition(old,parseFloat(node.style.left)+moveX/s,parseFloat(node.style.top)+moveY/s);
        patch.position=old.position;
      }else if(part==='image'){
        const index=moveY?reader.notesPageAt(top+box.height*factor/2,page):page;
        const target=reader.getNotesPageClientRect(index),old=note.rects[0];
        const x=(left-target.left)/target.width;
        patch.rects=[[moveX||index!==page?x:old[0],moveY||index!==page?(top-target.top)/target.height:old[1],
          index===page?old[2]:box.width*factor/target.width,index===page?old[3]:box.height*factor/target.height]];
        patch.pageIndex=index;
        if(index!==page&&cards.has(note.id)&&note.cardPageIndex==null)patch.cardPageIndex=page;
      }else{
        Object.assign(patch,positionLinks.movedPlacement(note,left,top,page));
      }
      if(part!=='image'&&note.position){
        if(!moveX&&(part==='card'||patch.pageIndex===page))patch.position.x=note.position.x;
        if(!moveY)patch.position.y=note.position.y;
      }
    }
    if(!byNote.size)return;
    const now=new Date().toISOString();
    for(const [note,patch] of byNote)Object.assign(note,patch,{updatedAt:now});
    mutate();layoutObjects([...byNote.keys()]);
    minimap?.view.changeNotes(new Set([...entries.map(e=>e.page),...[...byNote.keys()].map(n=>n.pageIndex)]));
  }
  function align(mode){
    const offsets=alignmentOffsets(entries,mode,BOARD_GAP*s);
    if(!offsets){toast('批注栏空间不足，无法按此方式排列。');return;}
    for(const offset of offsets){
      if(Math.abs(offset.x)<=s/64)offset.x=0;
      if(Math.abs(offset.y)<=s/64)offset.y=0;
    }
    finish(false,offsets);
  }
  const limits={left:bounds.left+minX,right:bounds.right+maxX,top:bounds.top+minY,bottom:bounds.bottom+maxY};
  return {preview:translated,finish,align,bounds,limits,transform:origin};
}
function beginObjectNudge(event){
  if(!state.doc||switchingDocument||state.editor||state.selection||noteNavigation.active||annotationRelink.active||
      positionLinks.active||cancelCardGesture||reader.cleanReading||reader.gesture||pickerActive||fullscreenTransition)return null;
  if(event.target!==document.body&&!workspace.viewport.contains(event.target))return null;
  if(boardSelection?.active)return boardSelection.movement();
  const session=state,note=state.notes.find(n=>n.id===state.selected),part=state.selectedPart;
  if(!note||part==='source'&&note.type!=='region')return null;
  const card=part==='card'&&cards.get(note.id);
  if(!card&&part!=='image'&&part!=='link'&&note.type!=='region')return null;
  const preview={...note},page=reader.getPageClientRect(note.pageIndex);if(!page)return null;
  const startX=card?parseFloat(card.style.left)||0:0,startY=card?parseFloat(card.style.top)||0:0;
  let left=startX,top=startY;
  function step(dx,dy){
    if(state!==session||state.selected!==note.id)return;
    if(card){
      const p=cardBoundsAt(note,card,left+dx/cardScale(),top+dy/cardScale());
      if(dx)left=p.left;if(dy)top=p.top;
      card.style.left=left+'px';card.style.top=top+'px';previewObject(note);
    }else if(part==='link'){
      const placement=positionLinks.nudge(preview,dx,dy);
      if(!placement)return;
      Object.assign(preview,placement);positionLinks.renderPreview(note,preview);previewObject(note);
    }else if(part==='image'){
      if(!images.nudge(preview,dx,dy))return;images.renderOne(preview);previewObject(preview);
    }else{
      const rs=preview.rects;
      const x=Math.max(-Math.min(...rs.map(r=>r[0])),Math.min(1-Math.max(...rs.map(r=>r[0]+r[2])),dx/page.width));
      const y=Math.max(-Math.min(...rs.map(r=>r[1])),Math.min(1-Math.max(...rs.map(r=>r[1]+r[3])),dy/page.height));
      preview.rects=rs.map(([a,b,w,h])=>[a+x,b+y,w,h]);reader.previewRegion(preview);regions.preview(preview);previewObject(preview);
    }
  }
  function finish(cancel){
    if(state!==session)return;
    const keys=card?['position']:part==='link'?['position','pageIndex','cardSize']:['rects','pageIndex'];
    if(card&&(Math.abs(left-startX)>.00001||Math.abs(top-startY)>.00001)){
      storeCardPosition(preview,left,top);
      if(note.position){if(left===startX)preview.position.x=note.position.x;if(top===startY)preview.position.y=note.position.y;}
    }
    const changed=keys.some(k=>JSON.stringify(preview[k])!==JSON.stringify(note[k]));
    if(changed&&!cancel){
      const old=note.pageIndex;
      if(part==='image'&&old!==preview.pageIndex&&hasAnnotationContent(note)&&note.cardPageIndex==null)note.cardPageIndex=old;
      for(const k of keys)if(preview[k]!==undefined)note[k]=preview[k];
      note.updatedAt=new Date().toISOString();mutate();
      if(!card&&part!=='link')reader.setAnnotations(state.notes,new Set([old,note.pageIndex]));
    }else if(!card&&part==='source')reader.previewRegion(note);
    layoutObjects([note]);
    if(changed&&!cancel)diagnostics.action('nudge',part);
  }
  return {step,finish};
}
function resizeCard(event, note, card, direction, onRelease) {
  if (switchingDocument || event.button !== 0) return;
  event.preventDefault(); event.stopPropagation(); if (!closeEditor()) return;
  selectNote(note.id,false,null,'card');
  const handle=event.currentTarget,preview={...note},origin=boardTransform(workspace);
  const rect=readingBounds(card);
  const renderScale=cardRenderScale(note),limits=getCardMinimumSize(card), minWidth=limits.width*renderScale;
  const minimum=limits.height*renderScale;
  handle.setPointerCapture(event.pointerId); let changed=false,resized=false,frame=0,point;
  resizingCard=preview;
  const paint=e=>{
    frame=0;
    const now=boardTransform(workspace),s=now.scale,delta=boardDragDelta(event,e,origin,now),travel=untrack.travel;
    if(!changed&&!travel.hasRawMotion&&Math.hypot(/[ew]/.test(direction)?delta.x:0,/[ns]/.test(direction)?delta.y:0)*origin.scale<3)return;
    const board=readingBounds($('#notes-board')),lane=cardLane(note),paper=reader.getNotesClientRect(cardPageIndex(note));
    const bounds={left:paper.left+BOARD_SIDE_MARGIN*s,right:paper.right-BOARD_SIDE_MARGIN*s,top:Math.max(board.top+6*s,paper.top),bottom:paper.bottom};
    const box=resizeOnSheet(rect,event,origin,now,{direction,bounds,paper,point:e,travel,minWidth:minWidth*s,minHeight:minimum*s,snap:magnet.project});
    const x=(box.left-board.left)/s,y=(box.top-board.top)/s,w=box.width/s,h=box.height/s;
    resized=Math.abs(w-rect.width/origin.scale)>.001||Math.abs(h-rect.height/origin.scale)>.001;
    const sizeScale=reader.getPageScale(cardPageIndex(note))*cardDisplayScale(note);
    storeCardPosition(preview,x,y);
    if(note.position) {
      if(Math.abs((box.top-now.top)/s-(rect.top-origin.top)/origin.scale)<.001)preview.position.y=note.position.y;
      if(Math.abs((box.left-now.left)/s-(rect.left-origin.left)/origin.scale)<.001)preview.position.x=note.position.x;
    }
    preview.cardSize=withCardZoom({width:w/sizeScale,height:h/sizeScale,autoHeight:false,layoutVersion:3},cardZoomLevel(note));
    changed=true;applyCardSize(preview,card);
    card.style.left=cardLeft(preview,cardWidth(card),lane)+'px';card.style.top=y+'px';previewObject(note);
  };
  const move=e=>{if(e.pointerId!==event.pointerId)return;point=e;if(!frame)frame=requestAnimationFrame(()=>paint(point));};
  const end = e => {
    if(e.pointerId!=null&&e.pointerId!==event.pointerId)return;
    cancelAnimationFrame(frame);if(e.type==='pointerup')paint(e);
    handle.removeEventListener('pointermove',move); handle.removeEventListener('pointerup',end); handle.removeEventListener('pointercancel',end);
    handle.removeEventListener('lostpointercapture',end);untrack();magnet.close();
    onRelease(changed||e.type!=='pointerup');
    resizingCard=null;
    if(e.type==='pointerup'&&resized){Object.assign(note,{cardSize:preview.cardSize,position:preview.position,updatedAt:new Date().toISOString()});draggedCardRelease.add(card);mutate();}
    cancelCardGesture = null;
    if (handle.hasPointerCapture(event.pointerId)) handle.releasePointerCapture(event.pointerId);
    queueObjectLayout(note);
  };
  const untrack=workspace.trackObjectDrag(event,move,end,direction);
  const magnet=dragAxis.resize(card,note,'card',()=>{if(point)move(point);});
  handle.addEventListener('lostpointercapture',end);
  cancelCardGesture = () => end({type:'pointercancel'});
  handle.addEventListener('pointermove',move);handle.addEventListener('pointerup',end);handle.addEventListener('pointercancel',end);
}
function fitCard(note,card,direction) {
  if(switchingDocument||!closeEditor())return;
  try {
    const minimum=getCardMinimumSize(card),maxWidth=Math.max(minimum.width,maxCardLayoutWidth(cardLane(note).width,cardRenderScale(note)));
    const size=measureCardFit(card,{horizontal:/[ew]/.test(direction),vertical:/[ns]/.test(direction),minWidth:minimum.width,maxWidth,minHeight:minimum.height});
    const oldWidth=parseFloat(getComputedStyle(card).width),oldHeight=parseFloat(getComputedStyle(card).height);
    if(Math.abs(size.width-oldWidth)<.5&&Math.abs(size.height-oldHeight)<.5)return;
    const singleScale=reader.getSinglePageScale(cardPageIndex(note));
    // Stored x is measured from the left edge of each lane.
    if(!note.position)storeCardPosition(note,card.offsetLeft,card.offsetTop);
    note.cardSize=withCardZoom({width:size.width/singleScale,height:size.height/singleScale,autoHeight:false,layoutVersion:3},cardZoomLevel(note));
    note.updatedAt=new Date().toISOString();applyCardSize(note,card);mutate();queueObjectLayout(note);
  }catch(error){toast(error.message||'暂时无法可靠计算最适尺寸，请稍后重试。',true);}
}
// The connector and its endpoints share one scrolling surface. Geometry is
// cached between document/layout changes; scrolling only clips cached bounds.
const connectorGeometry = new Map(), connectorNodes = new Map(), linkSources=new Map(), objectBottoms=new Map();
const foregroundConnector=$('#selected-connector');
function cardFocusUnit(note,level) {
  return 1/(workspace.canvasScale*cardRenderScale(note,level));
}
function syncCardFocusSize() {
  // Only these outlines use screen-sized strokes. Inheriting this variable
  // from the whole notes board restyled thousands of unrelated descendants.
  const card=cards.get(state.selected);
  if(card)card.style.setProperty('--card-focus-unit',cardFocusUnit(cardBindings.get(card).note));
  $('#annotation-composer')?.style.setProperty('--card-focus-unit',cardFocusUnit(null,state.editSession?.zoomLevel));
}
function setConnectorScale(scale) {
  $('#connectors').style.setProperty('--connector-scale',scale);
  foregroundConnector.style.setProperty('--connector-scale',scale);
}
// Keep the indexed path, its clipping and its original stacking position. The
// foreground SVG paints the same geometry and arrowhead via one <use>.
const connectorSlot=document.createElementNS(foregroundConnector.namespaceURI,'g');
connectorSlot.setAttribute('opacity','0');
function setRaisedConnector(next) {
  next ||= null;
  const old=connectorSlot.firstElementChild;
  if(old===next&&(next||!connectorSlot.parentNode))return;
  if(old){old.removeAttribute('id');connectorSlot.replaceWith(old);}
  if(next){
    next.replaceWith(connectorSlot);connectorSlot.append(next);
    next.id='active-connector-shape';
  } else connectorSlot.remove();
  foregroundConnector.toggleAttribute('hidden',!next||next.hasAttribute('hidden'));
}
const connectorIndex=new ConnectorWindow(),dirtyConnectors=new Set();
let previousConnectorView=null;
const cardPreviews=createCardPreviews($('#cards'),{scale:()=>workspace.canvasScale,inRange:(a,b)=>Array.from(connectorIndex.collect(a,b),id=>connectorGeometry.get(id)),
  viewport:workspace.viewport,sheet:workspace.notesLayer,available:()=>state.doc&&!switchingDocument&&!reader.cleanReading,cameraMoving:()=>workspace.cameraActive||reader.interactiveZoom,room:()=>reader.cardPreviewRoom(),record:card=>cardBindings.get(card)?.note});
reader.cardPreviews=cardPreviews;
let notesExtent=0,lastNotesHeight=0;
const visibleConnectors=new Set();
let connectorCameraBounds=null;
let connectorLayoutKey = '', connectorReadingBounds=null;
let resizeGeometryDirty = false;
function geometryKey() {
  return `${state.doc?.id}:${reader?.translationView?.mode}:${reader?.layoutRevision}:${reader?.cleanReading}`;
}
let scrollGeometryFrame=0;
function queueScrollGeometry(){
  if(!scrollGeometryFrame)scrollGeometryFrame=requestAnimationFrame(()=>{scrollGeometryFrame=0;if(state.doc&&!geometryFrame)updateConnectorVisibility();});
}
function readerGeometryChanged(force=false) {
  scheduleSelectionPosition();
  if(readingAreaResizing){if(force)resizeGeometryDirty=true;return;}
  if(Number.isInteger(force)){
    // A text layer refined glyph geometry. Only its source endpoints changed.
    const layer=reader.pages[force]?.marks,inv=readingToSvg($('#connectors'));
    if(layer&&inv&&!reader.isTranslatedPage(force)){
      const sources=new Map();
      for(const mark of layer.querySelectorAll('.pdf-mark')){
        const id=mark.dataset.id;if(!connectorGeometry.has(id))continue;
        const rect=readingBounds(mark),a=new DOMPoint(rect.left,rect.top).matrixTransform(inv),b=new DOMPoint(rect.right,rect.bottom).matrixTransform(inv);
        if(!sources.has(id))sources.set(id,[]);
        sources.get(id).push({left:a.x,top:a.y,right:b.x,bottom:b.y});
      }
      for(const [id,rects] of sources){const item=connectorGeometry.get(id);item.sources=rects;connectorIndex.set(id,item);dirtyConnectors.add(id);}
    }
    queueScrollGeometry();
  }
  else if (force || connectorLayoutKey !== geometryKey()) scheduleGeometry();
  else queueScrollGeometry();
}
function scheduleGeometry() {
  aiUI?.schedule();
  if(readingAreaResizing){resizeGeometryDirty=true;return;}
  if(!geometryFrame)geometryFrame=requestAnimationFrame(layoutCards);
}
let viewportGeometryFrame=0;
function scheduleViewportGeometry() {
  if(!reader?.interactiveZoom)aiUI?.schedule();
  if(viewportGeometryFrame)return;
  viewportGeometryFrame=requestAnimationFrame(()=>{
    if(reader?.interactiveZoom&&!workspace.cameraActive){
      viewportGeometryFrame=0;
      // Keep the selected object's small control overlay usable; defer bulk
      // image/card/connector work, which can cover dozens of overview pages.
      if(state.selected){regions?.render();annotationFocus?.render();highlightControls?.render();}
      state.editor?.layout();return;
    }
    viewportGeometryFrame=0;if(!state.doc||geometryFrame)return;
    // The camera moves a clipped copy of the sheet. Changing inherited handle
    // sizes here restyles every card, even the pages far outside that copy.
    if(workspace.cameraBounds){updateConnectorVisibility();return;}
    if(connectorLayoutKey!==geometryKey()){scheduleGeometry();return;}
    // The surface transform scales cards, editors and cached coordinates together.
    // Only screen-sized strokes/handles, clipping and image board limits change.
    setConnectorScale(workspace.canvasScale);
    syncCardFocusSize();
    images?.render();regions?.render();positionLinks?.updateControls();updateConnectorVisibility();boardSelection?.refresh();state.editor?.layout();updateDocumentInfo();
  });
}
function previewObject(note){
  if(!note||!state.doc||workspace.cameraActive)return;
  const linked=linkSources.get(note.id),source=linked||note,item=connectorGeometry.get(source.id);
  if(!item){if(state.selected===note.id)annotationFocus?.render();return;}
  const inverse=readingToSvg($('#connectors'));if(!inverse)return;
  const local=rect=>{const a=new DOMPoint(rect.left,rect.top).matrixTransform(inverse),b=new DOMPoint(rect.right,rect.bottom).matrixTransform(inverse);return {left:a.x,top:a.y,right:b.x,bottom:b.y};};
  const box=local(readingBounds(item.card)),header=item.isLink?box:local(readingBounds(item.card.querySelector('.card-meta-slot')));
  const sources=source.type==='region'||source.type==='image'||highlightControls?.dragging?sourceRects(note.type==='link'?source:note).map(local):item.sources;
  const mirror=item.isLink?item.card.dataset.mirror==='true':item.mirror;
  const next={...item,box,mirror,sources,start:{x:mirror?box.right:box.left,y:(header.top+header.bottom)/2}};
  connectorGeometry.set(source.id,next);updateConnectorVisibility(false,source.id);
}
function updateConnectorVisibility(rebuilt=false,only=null) {
  const windowBounds=workspace.cameraBounds;
  // A prepared zoom window already owns every visible card and connector.
  // Recheck when the clip moves, geometry changes, or native scrolling resumes.
  if(!rebuilt && !only && !dirtyConnectors.size && windowBounds && windowBounds===connectorCameraBounds)return;
  connectorCameraBounds=windowBounds;
  if(state.selected&&(!only||state.selectedPart!=='card'&&state.selectedPart!=='link'||highlightControls?.dragging)){annotationFocus?.render();highlightControls?.render();}
  if(reader?.interactiveZoom&&!workspace.cameraActive)return;
  if(!connectorReadingBounds || !connectorGeometry.size)return;
  // Endpoints already live in sheet coordinates. Scrolling only changes
  // the clip rectangle; reading the entire SVG's CTM here forces layout.
  const v=workspace.viewport,z=workspace.canvasScale;
  // At miniature scale the dense SVG can force the cards into each scroll
  // repaint. Isolate it without regrouping cards, images or their z-order.
  $('#connectors').toggleAttribute('data-overview-layer',z<=.125 && connectorNodes.size>=24);
  const left=(v.scrollLeft-(parseFloat(workspace.sheet.style.left)||0))/z, top=v.scrollTop/z;
  let view=windowBounds||{left,top,right:left+v.clientWidth/z,bottom:top+v.clientHeight/z};
  const old=previousConnectorView,bend=1/z;
  if(!windowBounds && reader.scrollIdle && z<=.125 && connectorGeometry.size>=24){
    // The native scrollport clips the buffered cards and paths. Keep their
    // sheet geometry untouched for small vertical steps. The reader's idle
    // refresh restores the exact clipped endpoints once input stops.
    if(old?.buffered && old.bend===bend && old.left===view.left && old.right===view.right &&
        old.top<=view.top && old.bottom>=view.bottom)view=old;
    else{
      const margin=(view.bottom-view.top)*.35;
      view={...view,top:view.top-margin,bottom:view.bottom+margin,buffered:true};
    }
  }
  cardPreviews.plan();
  if(view===old && !rebuilt && !only && !dirtyConnectors.size)return;
  const reading={left:Math.max(connectorReadingBounds.left,view.left),right:Math.min(connectorReadingBounds.right,view.right),top:view.top,bottom:view.bottom};
  const intersects=(a,b)=>a.right>b.left&&a.left<b.right&&a.bottom>b.top&&a.top<b.bottom;
  let changed;
  if(only)changed=Array.isArray(only)?only:[only];
  else if(rebuilt)changed=connectorGeometry.keys();
  else{
    changed=new Set(dirtyConnectors);
    if(old&&old.left===view.left&&old.right===view.right&&old.bend===bend&&old.bottom>=view.top&&view.bottom>=old.top){
      if(old.top!==view.top)connectorIndex.collect(Math.min(old.top,view.top),Math.max(old.top,view.top),changed);
      if(old.bottom!==view.bottom)connectorIndex.collect(Math.min(old.bottom,view.bottom),Math.max(old.bottom,view.bottom),changed);
    }else{
      for(const id of visibleConnectors)changed.add(id);
      connectorIndex.collect(view.top,view.bottom,changed);
    }
  }
  if(!only){dirtyConnectors.clear();previousConnectorView={...view,bend};}
  for(const id of changed){
    const item=connectorGeometry.get(id);if(!item)continue;
    const visible=intersects(item.box,view);
    if(visible)visibleConnectors.add(id);else visibleConnectors.delete(id);
    const visibility=visible?'visible':'hidden';
    if(!item.isLink&&item.card.style.visibility!==visibility){item.card.style.visibility=visibility;item.card.toggleAttribute('data-offscreen',!visible);}
    const path=connectorNodes.get(id); if(!path)continue;
    const clip=item.boardImage?view:reading;
    const source=visible && item.sources.findLast(r=>intersects(r,clip));
    if(path.id==='active-connector-shape')foregroundConnector.toggleAttribute('hidden',!source);
    if(!source) { if(!path.hasAttribute('hidden'))path.setAttribute('hidden',''); continue; }
    if(path.hasAttribute('hidden'))path.removeAttribute('hidden');
    const leftEdge=item.boardImage?item.start.x<(source.left+source.right)/2:(item.isLink?item.sourceMirror:item.mirror);
    const x=leftEdge?Math.max(source.left,clip.left):Math.min(source.right,clip.right), y=(Math.max(source.top,clip.top)+Math.min(source.bottom,clip.bottom))/2;
    const start=item.start;
    const sign=item.mirror?-1:1;
    const d=`M ${start.x} ${start.y} C ${start.x-sign*48*bend} ${start.y}, ${x+sign*52*bend} ${y}, ${x} ${y}`;
    if(path.getAttribute('d')!==d)path.setAttribute('d',d);
  }
}
function composerWidth(laneWidth,renderScale) {
  return Math.max(100,Math.min(480,laneWidth/cardModeScale()-24,maxCardLayoutWidth(laneWidth,renderScale)));
}
const objectQueue=new Map();
let objectFrame=0;
function queueObjectLayout(note) {
  if(!note)return;
  objectQueue.set(note.id,note);if(!objectFrame)objectFrame=requestAnimationFrame(()=>{
    objectFrame=0;const notes=[...objectQueue.values()];objectQueue.clear();
    if(!geometryFrame&&state.doc)layoutObjects(notes);
  });
}
function layoutCards() {
  if(geometryFrame)cancelAnimationFrame(geometryFrame);
  geometryFrame=0;objectQueue.clear();layoutObjects(null);
}
function layoutObjects(subset) {
  if(subset&&geometryFrame){layoutCards();return;}
  if(geometryFrame)cancelAnimationFrame(geometryFrame);
  geometryFrame=0; if(!state.doc || workspace.cameraActive&&!workspace.cameraPreparing)return;
  if(reader.cleanReading){connectorLayoutKey=geometryKey();return;}
  const boardElement=$('#notes-board'), board=readingBounds(boardElement),svg=$('#connectors');
  const scale=cardScale();
  setConnectorScale(workspace.canvasScale);
  syncCardFocusSize();
  const inverse=readingToSvg(svg); if(!inverse)return;
  const point=(x,y)=>new DOMPoint(x,y).matrixTransform(inverse);
  const local=r=>{const a=point(r.left,r.top),b=point(r.right,r.bottom);return {left:a.x,top:a.y,right:b.x,bottom:b.y};};
  const full=!subset;
  let notes=full?state.notes:[...new Set(subset.flatMap(n=>linkSources.has(n.id)?[n,linkSources.get(n.id)]:[n]))];
  if(tabAnnotations.loading)notes=notes.filter(n=>!tabAnnotations.pending(n));
  if(full)connectorReadingBounds=local(readingBounds(reader.stage));
  const markRects=new Map();
  for(const mark of full?$('#reader').querySelectorAll('.pdf-page[data-render-window] .pdf-mark'):[]) {
    const list=markRects.get(mark.dataset.id)||[]; list.push(local(readingBounds(mark)));markRects.set(mark.dataset.id,list);
  }
  if(full){connectorGeometry.clear();connectorIndex.clear();visibleConnectors.clear();dirtyConnectors.clear();linkSources.clear();objectBottoms.clear();notesExtent=0;}
  const live=new Set();
  const pages=new Map(), lanes=new Map();
  const pageAt=i=>{
    if(!pages.has(i))pages.set(i,reader.getPageClientRect(i));
    return pages.get(i);
  };
  const laneFor=note=>{
    const side=reader.pages[cardPageIndex(note)]?.side;
    if(!lanes.has(side))lanes.set(side,cardLane(note,board));
    return lanes.get(side);
  };
  // Measure stable page/lane geometry first. In particular, never force a
  // full layout after writing the position of each individual card.
  const placed=[];
  for(const note of notes){
    const card=cards.get(note.id);
    if(!card&&!note.positionLinkId)continue;
    pageAt(note.pageIndex);
    if(!card)continue;
    const index=cardPageIndex(note),page=pageAt(index);
    if(page)placed.push({note:resizingCard?.id===note.id?resizingCard:note,card,page,index,lane:laneFor(note)});
  }
  const cardBoard=$('#cards');
  if(full)cardBoard.dataset.measuring='';
  else for(const {card} of placed)card.dataset.previewMeasuring='';
  const minimum=placed.length?getCardMinimumSize(placed[0].card):null;
  if(minimum&&tabAnnotations.loading)mountSizing={revision:reader.layoutRevision,width:placed[0].lane.width,minimum};
  for(const {note,card,lane} of placed)applyCardSize(note,card,lane.width,true,minimum);
  for(const item of placed){
    item.measuredWidth=item.card.offsetWidth;
    item.width=item.measuredWidth*cardRenderScale(item.note);
    item.cropped=item.card.querySelector('.card-meta-slot').clientWidth<84;
  }
  for(const {note,card,page,index,lane,width,cropped} of placed){
    const x=cardLeft(note,width,lane);
    const y=(page.top-board.top)/scale+(note.position?.y??(note.rects?.[0]?.[1]||.1)*state.doc.pages[index].height)*reader.getPageScale(index);
    card.style.left=x+'px';card.style.top=y+'px';
    updateCardOverflow(card,cropped);
  }
  if(full)positionLinks?.render();else positionLinks?.refreshTargetLabels(notes);
  let mayShrink=false;
  for(const note of notes){
    const old=objectBottoms.get(note.id)||0;
    const card=cards.get(note.id);
    if(note.type==='link'&&!full)positionLinks.renderOne(note);
    const link=note.type==='link'?positionLinks.node(note.id):null;
    const bottom=card?card.offsetTop+cardHeight(card)+30:link?link.offsetTop+link.offsetHeight*reader.getPageScale(note.pageIndex)+6:0;
    if(bottom)objectBottoms.set(note.id,bottom);else objectBottoms.delete(note.id);
    if(old===notesExtent&&bottom<old)mayShrink=true;
    notesExtent=Math.max(notesExtent,bottom);
  }
  if(mayShrink){notesExtent=0;for(const value of objectBottoms.values())notesExtent=Math.max(notesExtent,value);}
  let notesBottom=notesExtent;
  const composer=$('#annotation-composer'),editing=state.editSession&&(state.notes.find(n=>n.id===state.editSession.id)||state.editSession.pending);
  if(composer&&editing) {
    const index=cardPageIndex(editing),page=pageAt(index),lane=laneFor(editing),edit=state.editSession;
    const renderScale=cardRenderScale(editing,edit.zoomLevel);
    composer.style.setProperty('--editor-default-width',composerWidth(lane.width,renderScale)+'px');
    composer.style.transform=`scale(${renderScale})`;
    const width=edit.hadCard?(cards.get(edit.id)?.offsetWidth??edit.width*reader.getSinglePageScale(index)):composer.offsetWidth;
    if(edit.hadCard&&edit.bodyWidth!==width){
      state.editor.syncCardViewport(cards.get(edit.id)?.querySelector('.card-scroll'));
      edit.bodyWidth=width;
    }
    const left=cardLeft(editing,width*renderScale,lane,edit.hadCard?12:12*cardModeScale());
    const top=(page.top-board.top)/scale+(editing.position?.y??(editing.rects?.[0]?.[1]||.1)*state.doc.pages[index].height)*reader.getPageScale(index);
    state.editor.place(left,top,scale,renderScale);
    notesBottom=Math.max(notesBottom,composer.offsetTop+composer.offsetHeight*renderScale+30);
    state.editor.layout();
  }
  if(full||notesBottom!==lastNotesHeight){workspace.contentHeight(notesBottom);lastNotesHeight=notesBottom;}
  if(full)images?.render();else for(const n of notes)if(n.type==='image')images?.renderOne(n);
  for(const note of notes) {
    if(note.positionLinkId)linkSources.set(note.positionLinkId,note);
    const card=note.positionLinkId?positionLinks.node(note.positionLinkId):cards.get(note.id);if(!card){connectorGeometry.delete(note.id);connectorIndex.remove(note.id);visibleConnectors.delete(note.id);continue;}
    const page=pageAt(note.pageIndex);if(!page)continue;
    const box=local(readingBounds(card)),header=note.positionLinkId?box:local(readingBounds(card.querySelector('.card-meta-slot')));
    const sources=note.type==='image'?sourceRects(note).map(local):reader.translationAnchorRects(note)?.map(local) || (full?markRects.get(note.id):sourceRects(note).map(local))|| (note.rects||[]).map(([x,y,w,h])=>local({left:page.left+x*page.width,top:page.top+y*page.height,right:page.left+(x+w)*page.width,bottom:page.top+(y+h)*page.height}));
    const mirror=note.positionLinkId?card.dataset.mirror==='true':laneFor(note).mirror;
    connectorGeometry.set(note.id,{card,box,mirror,isLink:!!note.positionLinkId,boardImage:note.type==='image'&&note.surface==='notes',sourceMirror:reader.readingMode==='double'&&reader.pages[note.pageIndex]?.side===0,start:{x:mirror?box.right:box.left,y:(header.top+header.bottom)/2},sources});
    connectorIndex.set(note.id,connectorGeometry.get(note.id));dirtyConnectors.add(note.id);
    if(note.type==='text')continue;
    live.add(note.id);
  }
  // Updating an SVG path invalidates layout for subsequent client-rect reads.
  // Collect every endpoint before touching the connector DOM.
  for(const item of placed)item.measuredHeight=item.card.offsetHeight;
  const pathLayer=$('#connector-paths'),newPaths=document.createDocumentFragment();
  for(const note of notes){
    if(!live.has(note.id))continue;
    let path=connectorNodes.get(note.id);
    if(!path){path=document.createElementNS('http://www.w3.org/2000/svg','path');path.dataset.id=note.id;path.setAttribute('marker-end','url(#arrow-head)');newPaths.append(path);connectorNodes.set(note.id,path);}
    path.setAttribute('class',`connector${(note.id===state.selected||note.positionLinkId===state.selected)?' selected':''}`);
    path.dataset.sourceType=note.type;
    path.setAttribute('stroke',/^#[\da-f]{6}$/i.test(note.color||'')?note.color:'#83c5a8');
  }
  if(newPaths.childElementCount)pathLayer.append(newPaths);
  for(const [id,path] of full?connectorNodes:notes.map(n=>[n.id,connectorNodes.get(n.id)]))if(path&&!live.has(id)){path.remove();connectorNodes.delete(id);}
  const selectedSource=linkSources.get(state.selected)?.id||state.selected;
  setRaisedConnector(!boardSelection?.active&&selectedSource?connectorNodes.get(selectedSource):null);
  for(const item of placed)cardPreviews.resized(item.card,item.measuredWidth,item.measuredHeight);
  if(full)delete cardBoard.dataset.measuring;
  if(full)cardPreviews.plan(true);
  else cardPreviews.changed(placed.map(({note})=>connectorGeometry.get(note.id)));
  connectorLayoutKey=geometryKey();
  regions?.render();updateConnectorVisibility(full);if(full)updateDocumentInfo();
  boardSelection?.refresh();
}
function downloadBlob(blob, name) { const url = URL.createObjectURL(blob), a = document.createElement('a'); a.href = url; a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(url), 10000); }
async function exportBackup() {
  if (!state.doc) return; flushEditor();
  const session=state, doc=session.doc;
  if (sessionDirty(session) || session.saveUncertain) {
    const result = await choose('导出哪个版本？', '当前还有未保存的修改。', [['save','保存后导出',true],['saved','导出已保存版本'],['cancel','取消']]);
    if (result === 'cancel') return;
    if (result === 'save') await saveNow(session);
  }
  const response = await request(`/api/documents/${doc.id}/export`); if (!response.ok) throw new Error('导出失败，请重试。');
  downloadBlob(await response.blob(), doc.name.replace(/\.pdf$/i, '') + '.pdfnoter.zip'); toast('备份包含已保存的 PDF、批注和图片');
}
function showLibrary() { ++openIntent;tabRequest?.abort();return enqueueNavigation(performHome); }
// Startup and reconnection can finish after the user has already requested
// a PDF. Neither refresh is a navigation intent or should unmount that PDF.
function refreshHomeIfVisible() {
  return enqueueNavigation(()=>{if(!state.doc)return performHome();});
}
const restoreTabsButton=$('#restore-window-tabs');
const restoreTabsLabel=restoreTabsButton.querySelector('.restore-tabs-label');
let restoringTabs=false;
function syncRestoreTabs(){
  const count=window.__pdfNoterPreviousTabs?.ids?.length||0;
  restoreTabsButton.hidden=!window.__pdfNoterNativeExitReady;
  restoreTabsButton.disabled=!serviceReady||!count||restoringTabs;
  restoreTabsLabel.textContent=restoringTabs?uiText('正在恢复标签页…'):count?uiText('恢复上次标签页（{0}）',count):uiText('恢复上次标签页');
  restoreTabsButton.title=count?uiText('按上次退出时的顺序打开 PDF，并回到当时的标签页'):uiText('上次退出时没有可恢复的标签页');
}
syncRestoreTabs();
window.addEventListener('pdf-noter-native-exit-ready',syncRestoreTabs);
document.addEventListener('pdf-noter-language',syncRestoreTabs);
function orderRestoredTabs(ids) {
  const ordered=new Map();
  for(const id of ids)if(sessions.has(id))ordered.set(id,sessions.get(id));
  for(const [id,s] of sessions)ordered.set(id,s);
  sessions.clear();
  for(const [id,s] of ordered)sessions.set(id,s);
}
restoreTabsButton.addEventListener('click',async()=>{
  const previousTabs=window.__pdfNoterPreviousTabs;
  if(!serviceReady || !previousTabs?.ids.length || restoringTabs || exitWorkflow.busy)return;
  const restore={...previousTabs,intent:++openIntent};
  restoringTabs=true;syncRestoreTabs();
  try{
    orderRestoredTabs(restore.ids);renderTabs();
    const priority=restore.ids.filter(id=>id!==restore.activeId);
    if(restore.ids.includes(restore.activeId))priority.unshift(restore.activeId);
    const results=await Promise.allSettled(priority.map(id=>openPdf({id,restore})));
    if(exitWorkflow.busy)return;
    if(restore.intent===openIntent && restore.activeId && !sessions.has(restore.activeId)){
      const fallback=restore.ids.find(id=>sessions.has(id));
      if(fallback)await activateTab(fallback);
    }
    const failed=[];
    results.forEach((result,i)=>{
      if(result.status!=='rejected')return;
      const doc=recentDocuments.find(item=>item.id===priority[i]);
      failed.push(doc ? `${doc.name} — ${result.reason.message}` : result.reason.message);
    });
    if(failed.length)await choose('部分标签页未能恢复',failed.join('\n'),[['ok','知道了',true]]);
  }catch(error){showError(error);}
  finally{restoringTabs=false;syncRestoreTabs();}
});
function updateRecentList(read) {
  // Home loads and confirmed removals share one list, including across tab switches.
  const task = recentQueue.then(read).then(documents => {
    recentDocuments = documents;
    if (!state.doc) shell.refreshRecent(recentDocuments, [...sessions.keys()]);
  });
  recentQueue = task.catch(() => {});
  return task;
}
async function removeRecent(id) {
  const doc = recentDocuments.find(item => item.id === id);
  if (!doc || state.doc) return;
  const answer = await choose('从最近打开的 PDF 中移出？',
    uiText('将「{0}」移出列表后，PDF 和批注仍保存在原处。重新打开文件即可将它加回列表。', doc.sourcePath || doc.name),
    [['cancel','取消'], ['remove','确认移出',true]], {confirmDelay:2000});
  if (answer !== 'remove') return;
  await updateRecentList(async () => {
    try {
      await api(`/api/documents/${encodeURIComponent(id)}/remove-recent`, {
        method:'POST', headers:{'Content-Type':'application/json'}, body:'{}'
      });
      return recentDocuments.filter(item => item.id !== id);
    } catch (error) {
      if (!['network','timeout'].includes(error.kind) && !(error.status >= 500)) throw error;
      const library = await api('/api/documents');
      if (library.documents.some(item => item.id === id)) throw error;
      return library.documents;
    }
  });
}
async function performHome() {
  if(!await leaveActiveView(true))return;
  try {
  releaseView({selectionCleared:true});state=createSession(settings.defaultColor);history=state.history;
  outline.hide();shell.showHome(recentDocuments,[...sessions.keys()]);images.render();regions.render();
  syncRestoreTabs();
  updateRecentList(async()=>{
    await visitQueue;
    return (await api('/api/documents')).documents;
  }).catch(error=>{
    if(error instanceof Error&&!state.doc)error.requiresReconnect=true;
    showError(error);
  });
  refreshSaveStatus(undefined,{switchView:true});updateDocumentInfo();$('#note-count').textContent='0';
  } finally { switchingDocument=false; }
}
function renderNoteList() {
  const query = $('#note-search').value.toLowerCase(), list = $('#notes-list'); list.replaceChildren();
  for (const note of state.notes.filter(note => !(note.type==='ink'&&note.inkOnly===true) && (note.type==='link'?`${positionLinks.title(note)} ${note.description}`:`${note.quote} ${note.comment}`).toLowerCase().includes(query)).sort((a,b) => a.pageIndex - b.pageIndex)) {
    const row = document.createElement('button'); row.className = 'note-list-row'; row.innerHTML = '<i class="note-list-dot"></i><span><b></b><small></small></span>'; row.querySelector('i').style.background = note.color; row.querySelector('b').textContent = note.comment || note.quote || '未填写的批注'; row.querySelector('small').textContent = `第 ${note.pageIndex + 1} 页 · ${note.quote || '页面批注'}`;
    row.dataset.noteId=note.id;
    if(note.type==='link'){row.querySelector('b').textContent=positionLinks.title(note);row.querySelector('small').textContent=`第 ${note.pageIndex+1} 页 · 链接${note.description?' · '+note.description:''}`;}
    row.addEventListener('click', () => navigateToNote(note)); list.append(row);
  }
  if (!list.children.length) { const empty = document.createElement('div'); empty.className = 'empty-list'; empty.textContent = query ? '没有匹配的批注' : '还没有批注，试着在 PDF 中选择一段文字。'; list.append(empty); }
}
function navigateObjectTarget(target,{onArrive,beforeFlight,preserveFocus=false,selectForShortcut=false}={}) {
  return navigateObject(target,{getSession:()=>state,workspace,navigator:noteNavigation,
    prepare:()=>{if(!workspace.preserveScroll(clearSelection))return false;outlineTargetSelection=null;return true;},
    rectsFor:(note,part)=>{
      tabAnnotations.ensure(note.id);
      return part==='source'||part==='image'?sourceRects(note):[readingBounds(part==='link'?positionLinks.node(note.id):cards.get(note.id))];
    },
    select:(id,part)=>selectNote(id,false,null,part),history:readingHistory,saveView:scheduleViewSave,
    revealSource:(index,note)=>{const restore=reader.revealTranslationSource(index);if(note.type==='image')images.renderOne(note);return restore;},
    notify:toast,valid:()=>!switchingDocument,preserveFocus,onArrive,beforeFlight,selectForShortcut});
}
function navigatePositionLink(note) {
  const session=state;
  if(note.type!=='link'||!session.notes.includes(note))return;
  if(isObjectTarget(note.target)){
    navigateObjectTarget(note.target,{onArrive:({note:destination,part})=>{
      const length=recordObjectHop(session.objectLinkTrail??=[],note.id,part==='link'?destination.id:null);
      if(length)toast('已回到访问过的链接，形成环回('+length+')');
    }});
    return;
  }
  if(!workspace.preserveScroll(clearSelection))return;
  outlineTargetSelection=null;readingHistory.record();
  noteNavigation.start(null,{valid:()=>state===session&&session.notes.includes(note)&&!switchingDocument,
    view:{resolve:()=>{
      const page=reader.getPageClientRect(note.target.pageIndex);if(!page)return null;
      const target=positionLinkScroll(note.target,page,readingBounds(workspace.viewport),{left:workspace.viewport.scrollLeft,top:workspace.viewport.scrollTop},workspace.ratio());
      workspace.reserveScrollTarget(target.top);return target;
    }},done:()=>{reader.currentPage=note.target.pageIndex;readingHistory.record();scheduleOutlinePosition();updateDocumentInfo();scheduleViewSave();}});
}
function returnToPositionLink(session,note,view) {
  if(session!==state||!session.notes.includes(note)||!view)return;
  readingHistory.record();outlineTargetSelection=null;
  const previous={readingMode:reader.readingMode,coverSingle:reader.coverSingle,cleanReading:reader.cleanReading,
    cleanColumns:state.viewState.cleanColumns,cleanTight:state.viewState.cleanTight,cleanReturnView:state.viewState.cleanReturnView};
  const destination={canvasScale:view.canvasScale,uiScale:view.uiScale,resolve:()=>readingHistory.target(view)};
  if(previous.readingMode!==view.readingMode||previous.coverSingle!==view.coverSingle||
     previous.cleanReading!==view.cleanReading||view.cleanReading&&(previous.cleanColumns!==view.cleanColumns||!!previous.cleanTight!==!!view.cleanTight)){
    const index=cameraAnchorPage();
    destination.layout={anchor:()=>reader.getPageClientRect(index),prepare:()=>applyReadingLayout(view),rollback:()=>applyReadingLayout(previous)};
  }
  noteNavigation.start(null,{valid:()=>session===state&&session.notes.includes(note)&&!switchingDocument,view:destination,
    done:()=>{selectNote(note.id);readingHistory.record();scheduleViewSave();},cancelled:()=>{if(session===state&&session.notes.includes(note))selectNote(note.id);}});
}
function navigateToNote(note,{sourceOnly=false,cardOnly=false,fromEditor=false}={}) {
  if(note.type==='ink'&&note.inkOnly===true)return;
  if(sourceOnly&&(note.type==='text'||!note.rects?.length))return;
  if(cardOnly&&!note.positionLinkId&&!hasAnnotationContent(note))return;
  const session=state;
  const editor=fromEditor&&state.editSession?.id===note.id?state.editor:null;
  if(fromEditor&&!editor)return;
  if(!editor&&!workspace.preserveScroll(clearSelection))return;
  const armRestore=sourceOnly&&note.surface!=='notes'?reader.revealTranslationSource(note.pageIndex):null;
  tabAnnotations.ensure(note.id);
  if(note.positionLinkId)tabAnnotations.ensure(note.positionLinkId);
  $('#notes-dialog').close();layoutCards();
  const view=readingBounds(workspace.viewport),sources=cardOnly?[]:sourceRects(note),card=readingBounds(note.positionLinkId?positionLinks.node(note.positionLinkId):note.type==='link'?positionLinks.node(note.id):cards.get(note.id));
  if(cardOnly&&!card)return;
  const union=rects=>({left:Math.min(...rects.map(r=>r.left)),right:Math.max(...rects.map(r=>r.right)),top:Math.min(...rects.map(r=>r.top)),bottom:Math.max(...rects.map(r=>r.bottom))});
  const all=[...sources,...(!sourceOnly&&card?[card]:[])];
  const page=reader.getPageClientRect(note.pageIndex);if(!page)return;
  const anchor=all.length?union(all):{left:page.left,right:page.right,top:page.top,bottom:page.top};
  const primary=sources.length?union(sources):card||anchor;
  // A large card should expose its beginning instead of centering an offscreen
  // middle. Source/list navigation keeps its established framing.
  const horizontal=cardOnly?{left:card.left,right:Math.min(card.right,card.left+view.width*.9)}:anchor.right-anchor.left<view.width*.9?anchor:primary;
  const vertical=cardOnly?{top:card.top,bottom:Math.min(card.bottom,card.top+view.height*.9)}:anchor.bottom-anchor.top<view.height*.9?anchor:primary;
  const ratio=workspace.ratio();
  const target={left:workspace.viewport.scrollLeft+((horizontal.left+horizontal.right-view.left-view.right)/2)/ratio,
    top:workspace.viewport.scrollTop+((vertical.top+vertical.bottom-view.top-view.bottom)/2)/ratio};
  outlineTargetSelection=null;
  readingHistory.record();noteNavigation.start(target,{preserveFocus:!!editor,valid:()=>state===session&&(!editor||state.editor===editor)&&session.notes.includes(note)&&!switchingDocument,
    cancelled:()=>armRestore?.(),
    done:()=>{
      const part=cardOnly?(note.positionLinkId?'link':'card'):sourceOnly?(note.type==='image'?'image':'source'):null;
      if(editor)selectNoteInPlace(note.id,false,null,part);
      else selectNote(cardOnly&&note.positionLinkId?note.positionLinkId:note.id,false,null,part);
      armRestore?.();readingHistory.record();scheduleViewSave();
    }});
}

function outlineViewKey() {
  const viewport=workspace.viewport;
  return [state.doc?.id,viewport.scrollLeft,viewport.scrollTop,viewport.clientWidth,viewport.clientHeight,
    workspace.canvasScale,workspace.uiScale,reader.readingMode,reader.coverSingle].join(':');
}
function scheduleOutlinePosition() {
  if(outlinePositionFrame)return;
  outlinePositionFrame=requestAnimationFrame(()=>{outlinePositionFrame=0;updateOutlinePosition();});
}
function updateOutlinePosition() {
  if(!outline||!state.doc||switchingDocument||workspace.cameraActive||reader.interactiveZoom||noteNavigation.active)return;
  const page=reader.pages[reader.currentPage]?.layoutBox;if(!page?.height)return;
  if(pageJumpHint&&pageJumpHint.view!==outlineViewKey())pageJumpHint=null;
  if(outlineTargetSelection&&outlineTargetSelection.view!==outlineViewKey())outlineTargetSelection=null;
  // Scroll offsets are quantized; a visually exact history landing can differ
  // by a fraction of a rendered pixel from the bookmark's native position.
  const y=(workspace.viewport.scrollTop+OUTLINE_INSET)/workspace.canvasScale;
  outline.setPosition(reader.currentPage,(y-page.top)/page.height,outlineTargetSelection?.id ?? null,1/(page.height*cardScale()));
}
function clearForPanelNavigation(){
  const focus=document.activeElement;
  const cleared=workspace.preserveScroll(clearSelection);
  if(cleared&&focus?.isConnected&&focus.closest('#pdf-search-panel,#outline-panel'))focus.focus({preventScroll:true});
  return cleared;
}
function navigateOutline(item) {
  return navigatePdfDestination(item, true);
}
function canFollowPdfLink() {
  return !switchingDocument && !pickerActive && !annotationRelink.active && !positionLinks.active && !workspace.cameraActive;
}
function navigatePdfDestination(item, fromOutline, fromTranslation = false) {
  if(!state.doc||switchingDocument||pickerActive||!Number.isInteger(item.pageIndex))return false;
  noteNavigation.complete();
  if(!clearForPanelNavigation())return false;
  const session=state,index=item.pageIndex;
  if(index<0||index>=session.doc.pageCount)return false;
  outlineTargetSelection=null;
  readingHistory.record();
  noteNavigation.start(null,{
    preserveFocus:true,valid:()=>state===session&&!switchingDocument,
    view:{resolve:()=>{
      const page=fromTranslation && reader.translation.mode==='side'
        ? reader.translation.clientRect(index)
        : reader.getPageClientRect(index);
      if(!page)return null;
      const viewport=workspace.viewport;
      const bounds=readingBounds(viewport),view={left:bounds.left,right:bounds.right,top:bounds.top,width:bounds.width};
      const panel=$('#outline-panel');
      if(outline.isOpen&&!outline.pinned&&!panel.hidden){
        const cover=readingRect(panel.getBoundingClientRect());
        if(cover.left<=view.left+1&&cover.right>view.left&&cover.right<view.right){view.left=cover.right;view.width=view.right-view.left;}
      }
      return outlineScrollTarget(item,page,view,{left:viewport.scrollLeft,top:viewport.scrollTop},workspace.ratio());
    }},
    done:()=>{
      reader.currentPage=index;$('#page-number').value=index+1;
      if(fromOutline)outlineTargetSelection={id:item.id,view:outlineViewKey()};
      else pageJumpHint={session,index,view:outlineViewKey()};
      updateOutlinePosition();
      updateDocumentInfo();readingHistory.record();scheduleViewSave();
      if(fromOutline&&!outlinePosition(item))toast('此目录未提供节位置，已定位到页首');
    }
  });
  return true;
}
function navigatePage(index) {
  if(!state.doc||switchingDocument||pickerActive||!workspace.preserveScroll(clearSelection))return false;
  index=Math.max(0,Math.min(state.doc.pageCount-1,Math.floor(Number(index)||0)));
  const page=reader.getPageClientRect(index);if(!page)return false;
  const session=state,viewport=workspace.viewport,view=readingBounds(viewport),ratio=workspace.ratio();
  const horizontal=page.width>view.width?page.left-view.left:(page.left<view.left?page.left-view.left:page.right>view.right?page.right-view.right:0);
  outlineTargetSelection=null;
  readingHistory.record();noteNavigation.start({left:viewport.scrollLeft+horizontal/ratio,top:viewport.scrollTop+(page.top-view.top)/ratio},
    {valid:()=>state===session&&!switchingDocument,done:()=>{reader.currentPage=index;pageJumpHint={session,index,view:outlineViewKey()};$('#page-number').value=index+1;scheduleOutlinePosition();updateDocumentInfo();readingHistory.record();scheduleViewSave();}});
  return true;
}
function navigateSearch(hit,session,selectHit) {
  if(state!==session||switchingDocument)return false;
  noteNavigation.complete();
  if(!clearForPanelNavigation())return false;
  if(hit.target)return navigateObjectTarget(hit.target,{preserveFocus:true,beforeFlight:selectHit});
  const page=reader.getPageClientRect(hit.pageIndex);if(!page||!hit.rects.length)return false;
  const [x,y,w,h]=hit.rects[0],viewport=workspace.viewport,view=readingBounds(viewport),ratio=workspace.ratio();
  selectHit();
  outlineTargetSelection=null;
  readingHistory.record();noteNavigation.start({left:viewport.scrollLeft+(page.left+(x+w/2)*page.width-(view.left+view.right)/2)/ratio,
    top:viewport.scrollTop+(page.top+(y+h/2)*page.height-(view.top+view.bottom)/2)/ratio},
    {preserveFocus:true,valid:()=>state===session&&!switchingDocument,done:()=>{readingHistory.record();scheduleViewSave();}});return true;
}

const anonymousMode = $('#anonymous-mode');
function applyAnonymousMode(enabled) {
  anonymousMode.checked = enabled;
  shell.setAnonymousMode(enabled);
  pdfOpens.setAnonymousMode(enabled);
  noteSync?.setAnonymousMode(enabled);
}
anonymousMode.addEventListener('change', async () => {
  const enabled = anonymousMode.checked;
  anonymousMode.disabled = true;
  applyAnonymousMode(enabled);
  try {
    const saved = await api('/api/preferences', {method:'POST', headers:{'Content-Type':'application/json'},
      body:JSON.stringify({anonymousMode:enabled})});
    applyAnonymousMode(saved.anonymousMode === true);
  } catch (error) {
    const saved = await api('/api/preferences').catch(() => null);
    if (saved) applyAnonymousMode(saved.anonymousMode === true);
    showError(error);
  } finally { anonymousMode.disabled = false; }
});
const externalLinks=createExternalLinks({dialog:$('#settings-dialog'),cards:$('#cards'),api,canFollow:canFollowPdfLink,onError:showError});
const settings=createSettings({button:$('#settings-button'),dialog:$('#settings-dialog'),
  save:payload=>api('/api/preferences',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)}),
  onSaved:()=>toast('颜色配置已保存'),
  onChange:(palette,previous)=>{
    // Only tool defaults change. Existing records and active editor content stay intact.
    for(const session of new Set([state,...sessions.values()])){
      if(previous.colors.includes(session.color)&&!palette.colors.includes(session.color))session.color=palette.defaultColor;
      const defaults=session.viewState?.highlightDefaults;
      if(defaults && !palette.colors.includes(defaults.color)){
        session.viewState.highlightDefaults={...defaults,color:palette.defaultColor};
        persistView(session);
      }
    }
    $('#color-palette').replaceChildren();
    for(const color of palette.colors){
      const button=document.createElement('button');button.type='button';button.className='swatch';button.style.setProperty('--swatch',color);button.dataset.color=color;
      button.title=`批注颜色 ${color}`;button.setAttribute('aria-label',button.title);button.addEventListener('click',()=>{
        if(state.tool==='select')rememberHighlight({...highlightAppearance(),color});
        else { state.color=color;syncToolColor(); }
      });
      $('#color-palette').append(button);
    }
    syncToolColor();selectionToolbar.setColors(palette.colors);annotationFocus.setColors(palette.colors);state.editor?.setColors(palette.colors);
    if(state.selection && !selectionPopover.hidden)selectionToolbar.setAppearance(highlightAppearance());
  }});
settings.apply({});
for (const id of ['open-button','welcome-open','library-open']) $(`#${id}`).addEventListener('click', () => choosePdf());
for (const id of ['path-open','library-path-open','menu-path-open']) $(`#${id}`).addEventListener('click', () => { if ($('#library-dialog').open) $('#library-dialog').close(); $('#path-dialog').showModal(); $('#path-input').focus(); });
$('#path-form').addEventListener('submit', event => { event.preventDefault(); const path = $('#path-input').value.trim(); if (path) { $('#path-dialog').close(); openPath(path); } });
$('#demo-button').addEventListener('click', async () => { const button = $('#demo-button'); button.disabled = true; try { await loadDocument(await api('/api/demo', { method: 'POST' })); } catch(error) { showError(error); } finally { button.disabled = false; } });
$('#home-button').addEventListener('click', event => { event.preventDefault(); showLibrary().catch(showError); });
$('#export-button').addEventListener('click', () => exportBackup().catch(showError));
$('#help-button').addEventListener('click', () => $('#help-dialog').showModal());
const showPublishedVersion = initializeVersionHistory();
document.querySelectorAll('[data-close]').forEach(button => button.addEventListener('click', () => $(`#${button.dataset.close}`).close()));
document.querySelectorAll('dialog:not(#settings-dialog)').forEach(dialog=>dismissOnBackdrop(dialog));
document.querySelectorAll('button[data-tool]').forEach(button => button.addEventListener('click', () => setTool(button.dataset.tool)));
$('#zoom-select').addEventListener('change', event => { if (event.target.value === 'custom') return; workspace.canvasZoom(event.target.value === 'fit' ? workspace.fitZoom : Number(event.target.value)); restoreNativeSelection(); });
function changeReadingMode() {
  if(reader.translationView?.mode==='side'){syncReadingModeControls();return;}
  const mode=$('#reading-mode').value,cover=$('#cover-single').checked;
  if(!state.doc||composing||!clearSelection()){syncReadingModeControls();return;}
  noteNavigation.cancel();workspace.cancelPan();workspace.finishZoom();reader.setInteractiveZoom(false);
  readingHistory.changeLayout(()=>{
    const view=structuredClone(captureView());
    try {
      const previousPage={scale:reader.getPageScale(view.pageIndex),left:reader.getPageClientRect(view.pageIndex).left};
      restoreView({...view,readingMode:mode,coverSingle:cover},previousPage);
      captureView();scheduleViewSave();
    } catch(error) {restoreView(view);showError(error);return false;}
  });
  syncReadingModeControls();
}
$('#reading-mode').addEventListener('change',changeReadingMode);
for(const [displayPanel,opener] of [[$('#display-options-panel'),$('#display-options')],[$('#minimap-options-panel'),$('#minimap-options')],[$('#mouse-options-panel'),$('#mouse-options')]])displayPanel.addEventListener('beforetoggle',event=>{
  if(event.newState!=='open')return;
  const r=opener.getBoundingClientRect(),unit=workspace.uiScale;
  const below=r.bottom/unit+4;
  displayPanel.style.left=Math.max(4,r.left/unit)+'px';displayPanel.style.top=below+'px';
  requestAnimationFrame(()=>{
    if(!displayPanel.matches(':popover-open'))return;
    displayPanel.style.left=Math.max(4,Math.min(r.left/unit,innerWidth/unit-displayPanel.offsetWidth-4))+'px';
    displayPanel.style.top=(below+displayPanel.offsetHeight<=innerHeight/unit?below:Math.max(4,r.top/unit-displayPanel.offsetHeight-4))+'px';
  });
});
function changeCleanLayout(enabled,columns,tight=!!state.viewState?.cleanTight){
  if(!state.doc || switchingDocument || composing || !clearSelection()){syncReadingModeControls();return;}
  noteNavigation.cancel();workspace.cancelPan();workspace.finishZoom();reader.setInteractiveZoom(false);positionLinks.cancel();
  readingHistory.changeLayout(()=>{
    const view={...captureView()}, wasGrid=reader.cleanGrid,scroll=workspace.viewport;
    const grid=enabled&&!!columns&&reader.translationView.mode!=='side';
    if(enabled&&!view.cleanReading)state.annotatedOffsetX=view.offsetX;
    const prior=view.cleanReturnView??{canvasScale:view.canvasScale,offsetX:state.annotatedOffsetX??view.offsetX};
    const spacingOnly=grid&&wasGrid&&view.cleanColumns===columns;
    applyReadingLayout({...view,cleanReading:enabled,cleanTight:tight,cleanColumns:columns,cleanReturnView:enabled&&columns?prior:undefined});
    if(grid)workspace.canvasZoom(spacingOnly?view.canvasScale:1);
    else if(wasGrid||view.cleanReturnView&&!enabled)workspace.canvasZoom(prior.canvasScale);
    const middle=Math.max(0,(scroll.scrollWidth-scroll.clientWidth)/2);
    const offsetX=spacingOnly?view.offsetX:enabled?middle/(workspace.notesLayer.offsetWidth*workspace.canvasScale):(view.cleanReturnView?.offsetX??state.annotatedOffsetX??view.offsetX);
    const offsetY=grid||wasGrid?Math.max(0,Math.min(1,view.offsetY)):view.offsetY;
    reader.currentPage=view.pageIndex;
    restoreReadingAnchor({...view,offsetX,offsetY});
    reader.refresh();captureView();scheduleViewSave();
  });
}
const cleanColumnsSelect=$('#clean-columns');
for(let columns=1;columns<=16;columns++)cleanColumnsSelect.add(new Option(String(columns),String(columns)));
cleanColumnsSelect.addEventListener('change',()=>changeCleanLayout(true,Number(cleanColumnsSelect.value)||undefined));
$('#clean-tight').addEventListener('change',event=>changeCleanLayout(true,state.viewState?.cleanColumns,event.target.checked));
$('#clean-reading').addEventListener('change',event=>changeCleanLayout(event.target.checked,state.viewState?.cleanColumns));
$('#show-connectors').addEventListener('change',event=>{
  if(!state.doc)return;
  workspace.sheet.toggleAttribute('data-hide-connectors',!event.target.checked);
  captureView();scheduleViewSave();
});
$('#cover-single').addEventListener('change',changeReadingMode);
$('#zoom-in').addEventListener('click', () => workspace.softwareZoom(workspace.uiScale * 1.1)); $('#zoom-out').addEventListener('click', () => workspace.softwareZoom(workspace.uiScale / 1.1));
const pageNumber = $('#page-number');
window.addEventListener('keydown', event => {
  if (!event.ctrlKey || event.altKey || event.shiftKey || event.metaKey || event.key.toLowerCase() !== 'g') return;
  if (event.defaultPrevented || event.isComposing || composing || event.keyCode === 229) return;
  event.preventDefault();
  if (!state.doc || switchingDocument || pageNumber.disabled || document.querySelector('dialog[open]')) return;
  noteNavigation.cancel();
  shellToolbar.closeMenus();
  contextMenu.hide();
  if (immersive.enabled) $('#shell-toolbar').setAttribute('data-page-jump', '');
  pageNumber.focus({preventScroll: true});
  pageNumber.select();
}, true);
pageNumber.addEventListener('blur', () => {
  $('#shell-toolbar').removeAttribute('data-page-jump');
  if (state.doc) pageNumber.value = reader.currentPage + 1;
});
pageNumber.addEventListener('keydown', event => {
  if (!state.doc || event.isComposing || composing || event.keyCode === 229) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    workspace.viewport.focus({preventScroll: true});
  } else if (event.key === 'Enter') {
    event.preventDefault();
    const index = Math.max(0, Math.min(state.doc.pageCount - 1, Math.floor(Number(pageNumber.value) - 1) || 0));
    if (navigatePage(index)) {
      pageNumber.blur();
      pageNumber.value = index + 1;
    }
  }
});
function boundControl(note) {
  // Keyboard traversal can reach a destination outside the mounted window.
  tabAnnotations.ensure(note.positionLinkId||note.id);
  if(note.positionLinkId)return positionLinks.node(note.positionLinkId)
    ?{kind:'object',part:'link',id:note.positionLinkId}:null;
  return cards.has(note.id)?createObjectTarget(note,'card'):null;
}
function jumpToBoundPart(target) {
  if(!target)return;
  noteNavigation.complete();
  navigateObjectTarget(target,{selectForShortcut:true});
}
resetAnnotationKeys=bindAnnotationShortcuts({
  current(){
    if(!state.selected||composing||switchingDocument||state.editor||state.selection||!getSelection()?.isCollapsed||
       reader.cleanReading||boardSelection?.busy||boardSelection?.active||annotationRelink.active||positionLinks.active||
       highlightControls.dragging||pickerActive||document.querySelector('dialog[open]'))return null;
    return {session:state,id:state.selected,part:state.selectedPart};
  },
  step({id,part},direction){
    const selected=state.notes.find(note=>note.id===id);
    if(!selected)return false;
    const source=linkedSource(selected)||selected,onSource=part==='source';
    if(source.type!=='highlight'){
      if(onSource)return false;
      toast('当前控件未绑定文字高亮批注');return true;
    }
    const next=adjacentHighlight(state.notes,source,direction,index=>reader.pages[index]?.words,onSource?undefined:boundControl);
    if(next)jumpToBoundPart(onSource?createObjectTarget(next,'source'):boundControl(next));
    return true;
  },
  toggle({id,part}){
    const selected=state.notes.find(note=>note.id===id),source=linkedSource(selected)||selected;
    if(!canRelinkMark(source))return;
    jumpToBoundPart(part==='source'||part==='image'?boundControl(source):createObjectTarget(source,source.type==='image'?'image':'source'));
  }
});
finishNudge=installObjectNudge(beginObjectNudge);
boardSelection=installBoardSelection({workspace,reader,dragAxis,
  enabled:()=>!!state.doc&&state.tool==='select'&&!state.editor&&!switchingDocument&&!reader.cleanReading&&
    !reader.gesture&&!workspace.cameraActive&&!noteNavigation.active&&!annotationRelink.active&&!positionLinks.active&&
    !pickerActive&&!fullscreenTransition&&!document.querySelector('dialog[open]'),
  records:()=>new Map(state.notes.map(note=>[note.id,note])),
  currentControl:()=>state.selectedPart==='card'?cards.get(state.selected):state.selectedPart==='image'?images.node(state.selected):
    state.selectedPart==='link'?positionLinks.node(state.selected):null,
  clearSingle:clearSelection,startMove:startBoardMove,ensureRange:tabAnnotations.ensureRange});
workspace.viewport.addEventListener('scroll', () => { cardPreviews.motion();if(pageJumpHint&&pageJumpHint.view!==outlineViewKey())pageJumpHint=null;scheduleSelectionPosition(); if(workspace.cameraActive||readingAreaResizing)return; queueScrollGeometry(); scheduleViewSave(); scheduleOutlinePosition(); }, { passive: true });
const snapToggle=$('#snap-toggle');
function toggleAlignment(){
  snapToggle.setAttribute('aria-pressed',String(snapToggle.getAttribute('aria-pressed')!=='true'));
  onSelectionPreferenceChange();
}
snapToggle.addEventListener('click',toggleAlignment);
installAlignmentShortcut(toggleAlignment,()=>!snapToggle.disabled&&!document.querySelector('dialog[open]'));
autoSelectionPopup.addEventListener('change', onSelectionPreferenceChange);
hideAnnotationPopup.addEventListener('change', onSelectionPreferenceChange);
// Preserve native selection when a view button takes focus, including the
// checkbox label's forwarded click. The native select still needs its mousedown.
document.addEventListener('mousedown', event => {
  if (event.button === 0 && state.selection && event.target.closest?.('#mouse-options,#mouse-options-panel,#zoom-in,#zoom-out')) event.preventDefault();
}, true);
function onViewportScrollbar(event) {
  if (event.target !== workspace.viewport) return false;
  const r = reader.getViewportRect(workspace.viewport);
  return readingPointer(event).clientX < r.left || readingPointer(event).clientX >= r.right || readingPointer(event).clientY < r.top || readingPointer(event).clientY >= r.bottom;
}
document.addEventListener('pointerdown', event => {
  if (event.button !== 0 || (!state.selection && !reader.selectionFrame)) return;
  if (event.target.closest?.('#selection-popover,#mouse-options,#mouse-options-panel,.zoom-controls,#zoom-select,#toolbar-more') || onViewportScrollbar(event)) return;
  // Chromium may still report the old blue range during the ensuing click.
  // Dismiss now, then let this gesture start a fresh range or activate a mark.
  dismissTextSelection(!event.shiftKey);
}, true);
let blankClick = null;
window.addEventListener('blur', () => { cancelCardGesture?.(); images?.cancel(); regions?.cancel(); reader.cancelGesture(); blankClick=null; });
workspace.viewport.addEventListener('pointerdown', event => {
  blankClick = event.button === 0 && !event.target.closest('.card-meta-float') && !onViewportScrollbar(event) ? {x:readingPointer(event).clientX,y:readingPointer(event).clientY,selected:state.selected,tool:state.tool,moved:false} : null;
}, true);
workspace.viewport.addEventListener('pointermove', event => {
  if (blankClick && Math.hypot(readingPointer(event).clientX-blankClick.x,readingPointer(event).clientY-blankClick.y)>3) blankClick.moved=true;
}, true);
workspace.viewport.addEventListener('click', event => {
  const candidate=blankClick; blankClick=null;
  if (!candidate || candidate.moved || candidate.tool!=='select' || candidate.selected!==state.selected || event.button!==0) return;
  if (event.target.closest('.note-card,.image-object,.position-link,.pdf-annotation,#annotation-composer,button,a,input,textarea,select,[contenteditable],.region-controls,.highlight-range-controls,.highlight-picker')) return;
  if (!getSelection()?.isCollapsed && !reader.notesHit(readingPointer(event).clientX,readingPointer(event).clientY) && !event.target.closest('#notes-board')) return;
  // Keep a single PDF click as the anchor for a subsequent Shift click.
  clearSelection({preserveCaret:event.target.closest('.pdf-text-layer')?.contains(getSelection()?.anchorNode)});
});
$('#notes-list-button').addEventListener('click', () => { renderNoteList(); $('#notes-dialog').showModal(); }); $('#note-search').addEventListener('input', renderNoteList);
$('#image-input').addEventListener('cancel', () => { imageRequest=null; });
$('#image-input').addEventListener('change', async () => {
  const file=$('#image-input').files[0],pending=imageRequest;imageRequest=null;
  if(!file||!pending||switchingDocument||pending.session!==state||pending.prepared.doc!==state.doc)return;
  try {
    if (!closeEditor()) return;
    await images.insertFile(file,pending.prepared.target,{prepared:pending.prepared});
    if(state===pending.session&&state.doc===pending.prepared.doc&&state.tool==='image')setTool('select');
  } catch(error) { showError(error); } finally { $('#image-input').value = ''; }
});
for(const id of ['import-button','menu-import-button'])$('#'+id).addEventListener('click', async () => {
  try {
    const backup = await pick('backup'); if (backup.cancelled) return;
    const destination = await pick('save-pdf'); if (destination.cancelled) return;
    const doc = await api('/api/restore', {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({path:backup.path,destination:destination.path})});
    await loadDocument(doc, true); toast('备份已导入');
  } catch (error) { showError(error); }
});
let changingFile=false;
function renamedFileName(name) {
  const dialog=$('#rename-dialog'),input=$('#rename-name');
  dialog.returnValue='';input.value=name;dialog.showModal();input.focus();input.setSelectionRange(0,name.replace(/\.pdf$/i,'').length);
  return new Promise(resolve=>dialog.addEventListener('close',()=>resolve(dialog.returnValue==='rename'?input.value:null),{once:true}));
}
async function changeDocumentFile(mode) {
  const s=state, doc=s.doc;
  if(changingFile||!doc||composing||document.querySelector('dialog[open]'))return;
  changingFile=true;
  try{
    const destination=mode==='rename'?await renamedFileName(doc.name):(await pick('save-copy',doc.sourcePath)).path;
    if(!destination||s!==state)return;
    if(mode==='rename'?destination===doc.name:destination.replaceAll('\\','/').toLowerCase()===doc.sourcePath.replaceAll('\\','/').toLowerCase())return;
    if(s.saving)await s.saving;
    await Promise.all([...s.pendingUploads]);
    if(s!==state||!closeEditor())return;
    captureView();await persistView(s);
    const saved=mode==='save-copy'?captureSaveSnapshot(s):null;
    const body={destination,revision:doc.revision,request:crypto.randomUUID().replaceAll('-','')};
    if(saved)Object.assign(body,{annotations:saved.annotations,aiHistory:saved.aiHistory});
    let updated, recovered = false;
    try{
      updated=await api('/api/documents/'+doc.id+'/'+mode,{method:'POST',timeoutMs:300000,headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
    }catch(error){
      if(!error.status){
        const receipt=await api('/api/documents/'+doc.id+'/file-receipts/'+body.request).catch(()=>null);
        updated=receipt?.document;
        recovered=Boolean(updated);
      }
      if(!updated)throw error;
    }
    if(updated.unchanged)return;
    if(mode==='rename'){
      Object.assign(doc,{name:updated.name,sourcePath:updated.sourcePath,notesPath:updated.notesPath});
      refreshSaveStatus();toast('已重命名 PDF 和附属文件');return;
    }
    if(await loadDocument(updated)===false)return;
    // Retire the source tab only if its live contents still equal the copied snapshot.
    if(!updated.keepSourceOpen && !recovered && state.doc?.id===updated.id && saved.snapshot===captureSaveSnapshot(s).snapshot && !s.conflict && !s.saveUncertain){
      s.notes=structuredClone(s.savedNotes);s.aiHistory=structuredClone(s.savedAiHistory);
      await drafts.write(s,null);await closeTab(doc.id);
    }
    toast('已打开另存的 PDF');
  }finally{changingFile=false;}
}
for(const [id,mode] of [['rename-pdf','rename'],['save-copy','save-copy']])
  $('#'+id).addEventListener('click',()=>changeDocumentFile(mode).catch(showError));
$('#save-status').addEventListener('click', () => saveNow().catch(showError));
$('#draft-import').addEventListener('click', () => {
  if (!state.doc) { toast('请先打开草稿对应的 PDF。'); return; }
  $('#draft-input').click();
});
$('#draft-input').addEventListener('change', async () => {
  const file=$('#draft-input').files[0], documentId=state.doc?.id;
  if (!file || !documentId) return;
  try {
    if (file.size>16*1024*1024) throw new Error('草稿超过 16 MiB 上限。');
    const draft=JSON.parse(await file.text());
    if (draft.version!==undefined && (!Number.isInteger(draft.version)||draft.version<1||draft.version>SIDECAR_VERSION)) throw new Error('草稿格式版本不受支持。');
    if (draft.documentId!==documentId) throw new Error('草稿与当前 PDF 不匹配，请打开对应的 PDF。');
    let annotations=draft.annotations,aiHistory=draft.aiHistory;
    const recovered=[draft.recoveryDraft,...(Array.isArray(draft.recoveryDrafts)?draft.recoveryDrafts:[])].filter(item=>item?.annotations);
    if (recovered.length) {
      const version=await choose('选择草稿版本','选择需要载入的草稿，正式笔记仍需 Ctrl+S 保存。', [['current','导出时的草稿',true],...recovered.map((item,index)=>[String(index),`历史恢复草稿 ${index+1}${item.at?' · '+new Date(item.at).toLocaleString():''}`]),['cancel','取消']]);
      if (version==='cancel') return;
      if (version!=='current') ({annotations,aiHistory}=recovered[Number(version)]);
    }
    if((draft.version||1)<5&&annotations?.some(note=>note.importSource!==undefined))throw new Error('旧格式草稿不能包含迁移来源。');
    if((draft.version||1)<6&&annotations?.some(note=>note.erasures!==undefined))throw new Error('旧格式草稿不能包含像素擦除记录。');
    if((draft.version||1)<7&&annotations?.some(note=>note.inkOnly!==undefined))throw new Error('旧格式草稿不能包含纯绘画属性。');
    if((draft.version||1)<17&&annotations?.some(note=>isObjectTarget(note.target)||note.cardAnchorId!==undefined))throw new Error('对象链接需要 v17 格式的草稿。');
    if((draft.version||1)<8&&annotations?.some(note=>note.cardPageIndex!==undefined||note.cardOrigin!==undefined))throw new Error('旧格式草稿不能包含重新链接信息。');
    const result=await api(`/api/documents/${documentId}/draft/validate`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({annotations,aiHistory,version:draft.version??1})});
    // Validate the rich-text representation before replacing the current session.
    for (const note of result.annotations) if(note.type!=='link')globalThis.LeafMarkdown.validate(note);
    if (state.doc?.id!==documentId) return;
    const choice=await choose('载入未保存的草稿？',`载入 ${result.annotations.length} 条批注。${result.aiHistory?'同时恢复草稿里的 AI 批次历史。':''}按 Ctrl+S 后写入 PDF 旁。`,[['import','载入草稿',true],['cancel','取消']]);
    if (choice!=='import' || state.doc?.id!==documentId || !clearSelection()) return;
    const target=state, baseline=documentSnapshot(target.notes,target.aiHistory);
    const restored=await hydrateNotes({...target.doc,annotations:result.annotations,aiHistory:result.aiHistory});
    if(state!==target || target.closing)return;
    if(documentSnapshot(target.notes,target.aiHistory)!==baseline){toast('载入期间批注有更新，请重新导入草稿。');return;}
    importDocumentDraft(state,restored.notes,restored.aiHistory);
    prepareWidthRepair(state);state.widthRepair.start();
    renderCards(); reader.setAnnotations(state.notes);
    retainDraft(); refreshSaveStatus(); updateCounts(); scheduleGeometry();
    toast('草稿已载入，Ctrl+S 保存。');
  } catch(error) { showError(error); }
  finally { $('#draft-input').value=''; }
});
$('#draft-download').addEventListener('click', () => {
  if (!state.doc) return; flushEditor();
  let oldDraft = null, recoveryDraft = state.recoveryDraft;
  try { oldDraft = JSON.parse(localStorage.getItem(draftKey(state.doc.id))); recoveryDraft ||= JSON.parse(localStorage.getItem(recoveryKey(state.doc.id))); } catch {}
  const live=state.conflict || state.saveUncertain || isDirty();
  if(!live && !oldDraft && !recoveryDraft && !state.recoveryDrafts.length){toast('所有更改已保存到 PDF 旁。');return;}
  const current=live?null:oldDraft;
  const payload={format:'pdf-noter-draft',version:SIDECAR_VERSION,revision:state.doc.revision,documentId:state.doc.id,name:state.doc.name,
    annotations:current?.annotations??state.notes,aiHistory:current?.aiHistory??state.aiHistory,
    ...(recoveryDraft?{recoveryDraft}:{}),recoveryDrafts:state.recoveryDrafts};
  downloadBlob(new Blob([JSON.stringify(payload,null,2)],{type:'application/json'}),'未保存的批注草稿.json');
});
window.addEventListener('keydown', event => {
  if($('#settings-dialog').open&&(event.ctrlKey||event.metaKey)){
    if(event.key.toLowerCase()==='s'){event.preventDefault();event.stopImmediatePropagation();settings.save();return;}
    if(['z','y'].includes(event.key.toLowerCase())){event.stopImmediatePropagation();if(!event.target.closest('input'))event.preventDefault();return;}
  }
  if(document.querySelector('.bookx-import[open]')&&(event.ctrlKey||event.metaKey)&&['s','z','y'].includes(event.key.toLowerCase())){event.preventDefault();event.stopImmediatePropagation();return;}
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') { event.preventDefault(); event.stopImmediatePropagation(); saveNow().catch(showError); return; }
  if ((event.ctrlKey || event.metaKey) && !event.altKey && ['z','y'].includes(event.key.toLowerCase()) && !event.target.closest('input,textarea,[contenteditable="true"]')) { event.preventDefault(); event.stopImmediatePropagation(); undoDocument(event.shiftKey || event.key.toLowerCase() === 'y'); }
}, true);
window.addEventListener('keydown', event => {
  if(event.defaultPrevented||event.isComposing||composing||event.keyCode===229)return;
  if (event.key === 'Escape' && !event.defaultPrevented && !event.isComposing && event.keyCode !== 229 && !event.target.closest('dialog')) {
    if (clearSelection()) setTool('select'); event.preventDefault(); return;
  }
  if (event.target.isContentEditable||event.target.closest('input,textarea,select,dialog')) return;
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  if(event.key==='Delete'&&boardSelection?.busy)return;
  if(event.key==='Delete'&&boardSelection?.active){
    if(state.editor||document.querySelector('dialog[open]'))return;
    event.preventDefault();deleteControls(boardSelection.members.map(({note,part})=>({id:note.id,part})));return;
  }
  const selected=state.notes.find(note=>note.id===state.selected);
  if(selected&&(event.key==='Delete'||(event.key==='Backspace'&&selected.type==='image'))){
    if(reader.isTranslationTarget(getSelection()?.anchorNode))return;
    if(state.editor||document.querySelector('dialog[open]'))return;
    event.preventDefault();
    if(state.selectedPart==='source')deleteNote(selected.id);
    else deleteControls([{id:selected.id,part:state.selectedPart}]);
    return;
  }
  const tool=toolShortcuts.get(event.key.toLowerCase());
  if(tool)setTool(tool);
});
function taskWarning(s) {
  const names=[ocr.busy(s)&&'OCR',translations.busy(s)&&'AI 翻译'].filter(Boolean);
  return names.length?'《'+s.doc.name+'》的'+names.join('和')+'正在进行。关闭将暂停任务，重开后可继续。':'';
}
function needsExitProtection() {
  return changingFile||composing||switchingDocument||bookxImport.busy||[...sessions.values()].some(s=>taskWarning(s)||sessionDirty(s)||s.saving||s.saveUncertain||s.conflict||s.draftError||s.pendingUploads.size);
}
window.addEventListener('beforeunload', event => {
  if(exitWorkflow?.approved && !needsExitProtection())return;
  if(exitWorkflow?.approved)exitWorkflow.revoke();
  let invalidEdit = false;
  try { noteNavigation.cancel();flushEditor(); } catch { invalidEdit = true; }
  if(state.doc){captureView();persistView(state,true);}
  for(const session of sessions.values())retainDraft(session);
  if(invalidEdit || exitWorkflow?.busy || needsExitProtection()) { event.preventDefault(); event.returnValue=''; }
});
document.addEventListener('compositionstart',()=>{composing=true;});
document.addEventListener('compositionend',()=>{composing=false;});
document.addEventListener('visibilitychange', () => { if (document.hidden) { try { flushEditor(); } catch (error) { showError(error); } retainDraft(); } });
window.addEventListener('dragover', event => { if (event.dataTransfer?.types.includes('Files')) event.preventDefault(); });
window.addEventListener('drop', event => { event.preventDefault(); const file = event.dataTransfer?.files[0]; if (file?.type === 'application/pdf' || /\.pdf$/i.test(file?.name || '')) { toast('请在文件选择器中重新选择原 PDF。'); choosePdf(file.name); } });
new ResizeObserver(() => {
  if(readingAreaResizing)return;
  // ResizeObserver runs after the reader's fit-layout observer, before paint.
  // Update in this batch so an old arrow is never painted across a new divider.
  if (connectorLayoutKey!==geometryKey()) {
    if (geometryFrame) cancelAnimationFrame(geometryFrame);
    layoutCards();
  } else scheduleViewportGeometry();
}).observe($('#notes-board'));


let exitProgress;
exitWorkflow=createExitWorkflow({
  getSessions:()=>sessions.values(),isDirty:s=>!s.syncLocked&&sessionDirty(s),
  confirm:async()=>{
    const all=[...sessions.values()];
    await Promise.allSettled(all.flatMap(s=>[ocr.refresh(s),translations.refresh(s)]));
    const warnings=all.map(taskWarning).filter(Boolean);
    if(!warnings.length&&all.length&&all.every(s=>s.syncLocked||noteSync.auto(s)))return 'leave';
    return needsExitProtection()?choose(warnings.length?'离开将暂停后台任务':'离开 PDF Noter？',[...warnings,'选择“离开”会保存所有标签中的未保存修改，保存成功后退出。'].join('\n'),[
    ['leave','离开',true],['cancel','取消']
  ],{exit:true}):'leave';},
  prepare:async()=>{
    await Promise.allSettled([...sessions.values()].map(s=>s.syncOperation).filter(Boolean));
    if(changingFile||pickerActive||fullscreenTransition||switchingDocument)throw new Error('正在切换窗口或处理文件，请稍后再退出。');
    if(bookxImport.busy)throw new Error('笔记迁移尚未结束，请先完成或取消迁移，再退出。');
    if(composing)throw new Error('请先完成当前输入法文字，再退出。');
    pdfOpens.cancelAll();
    noteNavigation.cancel();highlightControls.cancel();inkTool.cancel();cancelCardGesture?.();
    positionLinks.cancelGesture();images.cancel();regions.cancel();reader.cancelGesture();workspace.cancelPan();
    finishNudge();flushEditor();
    if(state.doc){captureView();persistView(state,true);}
  },
  reconcileConflict:async session=>{
    const remote=await api('/api/documents/'+session.doc.id);
    return reconcileSavedRevision(session,remote,captureSaveSnapshot(session),session.saveUncertain);
  },
  save:session=>saveNow(session),
  flush:async session=>{await retainDraft(session);await drafts.flush(session.doc.id);await Promise.all([viewQueues.get(session.doc.id),visitQueue]);},
  beforeClose:async all=>{await selectionPreferenceWrite;for(const s of all){await ocr.pause(s);if(translations.busy(s))await translations.close(s);await noteSync.close(s);}},
  onPhase:phase=>{
    document.body.dataset.exitPhase=phase;
    if(phase==='saving'){
      exitProgress=document.createElement('dialog');exitProgress.className='choice-dialog';exitProgress.dataset.exitDialog='';
      const heading=document.createElement('h2');heading.textContent='正在保存并退出…';
      const text=document.createElement('p');text.textContent='请稍候，所有标签保存成功后会自动关闭。';
      exitProgress.append(heading,text);exitProgress.addEventListener('cancel',event=>event.preventDefault());
      document.body.append(exitProgress);exitProgress.showModal();
    }else if(phase!=='approved'&&exitProgress){exitProgress.close();exitProgress.remove();exitProgress=null;}
    if(phase==='idle')refreshSaveStatus();
  },
  onError:error=>choose('尚未退出',`保存未完成，窗口和未保存内容已保留。\n${error.message||'请检查本地服务后重试。'}`,[['cancel','返回阅读',true]],{exit:true})
});
// Only the launcher-owned Chromium bridge calls these. Ordinary browser tabs
// retain their native beforeunload protection; unload never starts a save.
window.__pdfNoterRequestClose=()=>{
  if(!exitWorkflow.busy){try{flushEditor();}catch{/* Prepare reports validation errors without removing the editor. */}}
  return exitWorkflow.request().then(ok=>{if(!ok)window.__pdfNoterRestartRequested=false;return ok;});
};
window.__pdfNoterExitTabs=()=>{
  if(!exitWorkflow.approved)return null;
  if(!sessions.size&&!closedLastTab&&window.__pdfNoterPreviousTabs)return window.__pdfNoterPreviousTabs;
  return {ids:[...sessions.keys()],activeId:state.doc?.id??null};
};
window.__pdfNoterCloseFailed=()=>{window.__pdfNoterRestartRequested=false;exitWorkflow.revoke();toast('窗口未关闭，内容已保留。请重试退出。',true);};

function openUIBlocked() {
  return !serviceReady || changingFile || switchingDocument || pickerActive || fullscreenTransition ||
    composing || exitWorkflow.busy || bookxImport.busy || $('#retry-connection').disabled || !!document.querySelector('dialog[open]');
}
async function openExplorerFile(path, signal) {
  window.focus();
  await waitForOpenUI(signal);
  // Acknowledge handoff to the local queue so another double-click is not
  // stuck behind a slow file in the native FIFO.
  openPdf({path,explorer:true}).catch(error=>{
    if(!signal.aborted)toast(`无法打开 ${path.split(/[\\/]/).pop()}。\n${error.message}`,true);
  });
}
let explorerReceiver;
function startExplorerReceiver() {
  startAiReceiver();
  const token=window.__pdfNoterOpenFilesToken;
  if(!token || explorerReceiver) return;
  const controller=new AbortController();explorerReceiver=controller;
  receiveExplorerFiles({token, api, openFile:openExplorerFile, storage:window.sessionStorage, signal:controller.signal,
    onError:(path,error)=>toast(`无法打开 ${path.split(/[\\/]/).pop()}。\n${error.message}`,true)
  }).catch(showError).finally(()=>{if(explorerReceiver===controller)explorerReceiver=null;});
}
function startAiReceiver(){
  if(!serviceReady||aiReceiver||!window.__pdfNoterAiToken)return;
  const controller=new AbortController();aiReceiver=controller;
  receiveAiRequests(window.__pdfNoterAiToken,api,aiBatches.dispatch,controller.signal)
    .finally(()=>{if(aiReceiver===controller)aiReceiver=null;});
}
window.addEventListener('pdf-noter-native-exit-ready',startAiReceiver);
window.addEventListener('pagehide',()=>{aiReceiver?.abort();aiReceiver=null;});
window.addEventListener('pagehide',()=>{pdfOpens.cancelAll();explorerReceiver?.abort();explorerReceiver=null;});
window.addEventListener('pageshow',event=>{if(event.persisted && serviceReady)startExplorerReceiver();});

const startDistribution = distributionUI({api, onError:showError, showPublishedVersion,
  documents:()=>[...sessions.values()].map(s=>({id:s.doc.id, name:s.doc.name})),
  restart:async()=>{
    window.__pdfNoterRestartRequested = true;
    try {
      if(window.pdfNoterLinux)await window.pdfNoterLinux.restart();
      else await api('/api/updates/restart', {method:'POST', headers:{'Content-Type':'application/json'}, body:'{}'});
    }
    catch (error) { window.__pdfNoterRestartRequested = false; throw error; }
  }
});
noteSync=createNoteSync({api,current:()=>state,sessions,pick,openPdf:openPath,fail:showError,notify:toast,
  lockChanged:()=>renderTabs(undefined,{switchView:true}),
  safe:s=>canSwitchOcr(s)&&!s.conflict&&!s.ocrHandoff&&!s.saveAttempt&&!taskWarning(s)&&
    !aiBatches.scopes(s).some(scope=>scope.state==='editing')&&
    (s!==state||!(boardSelection?.busy||annotationRelink?.active||positionLinks?.active||changingFile)),
  prepare:async s=>{if(s.saving)await s.saving;if(sessionDirty(s)||s.saveUncertain||s.conflict)await saveNow(s);},
  reload:s=>enqueueNavigation(async()=>{
    if(sessions.get(s.doc.id)!==s)return;
    const doc=await api('/api/documents/'+s.doc.id), hydrated=await hydrateNotes(doc);
    const outlineItems=(await api('/api/documents/'+s.doc.id+'/outline')).items;
    const active=state===s,view=active?structuredClone(captureView()):s.viewState;
    if(active){readingHistory.flush();releaseView();}
    s.widthRepair?.dispose();tabCache.forget(s);reader.tabPreviews.forget(s.doc.id);aiBatches.retire(s);
    s.doc=doc;s.notes=hydrated.notes;s.savedNotes=structuredClone(s.notes);loadAiBaseline(s,hydrated);
    s.selected=null;s.search=null;s.saveAttempt=null;s.conflict=false;s.saveUncertain=false;
    s.needsUpgrade=doc.notesVersion!==SIDECAR_VERSION||hydrated.migrated;s.viewState=view;s.outline=outlineItems;
    s.handle=crypto.randomUUID();s.editGeneration++;s.history.reset(s.notes);prepareWidthRepair(s);
    if(active){
      switchingDocument=true;
      try{
        outline.showDocument(doc.id,s.outline,view?.outlineExpanded||[]);
        await mountSessionView(s,view);renderCards();translations.activate(s);ocr.activate(s);
        readingHistory.activate();pdfSearch.activate();scheduleOutlinePosition();scheduleGeometry();updateCounts();
      }finally{switchingDocument=false;}
    }
    refreshSaveStatus();
  }),
  navigate:(s,item)=>{
    if(s!==state)return;
    noteNavigation.complete();
    const candidates=[item.local,item.remote].flatMap(value=>Array.isArray(value)?value:value?.notes||[]);
    const target=candidates.map(n=>s.notes.find(note=>note.id===n.id)).find(Boolean);
    if(target){selectNote(target.id,false);navigateToNote(target);}
    else if(item.page)navigatePage(item.page-1);
  }
});
async function boot() {
  const health = await api('/api/health');
  requireCompatibleService(health);
  serviceReady = true;
  await noteSync.init();
  const preferences=await api('/api/preferences');applyAnonymousMode(preferences.anonymousMode===true);externalLinks.apply(preferences);settings.loadLanguage(preferences.uiLanguage);applySelectionPreferences(preferences);outline.setWidth(preferences.outlineWidth);outline.setPinned(preferences.outlinePinned);theme.apply(preferences.theme);settings.apply(preferences);translations.setLanguages(preferences.translationLanguages);$('#settings-button').disabled=false;
  await refreshHomeIfVisible();
  await immersive.initialize().catch(showError);
  if(window.pdfNoterLinux)await window.pdfNoterLinux.ready();
  startExplorerReceiver();
  if(!openIntent && window.__pdfNoterRestoreAfterUpdate && !restoreTabsButton.disabled) restoreTabsButton.click();
  void startDistribution();
}
async function reconnect() {
  const button=$('#retry-connection');if(button.disabled)return;button.disabled=true;
  try{
    flushEditor();requireCompatibleService(await api('/api/health'));serviceReady=true;
    for(const session of sessions.values()){
      if(session.saving)continue;
      const {doc,saveAttempt}=session, revision=doc.revision;
      const remote=await api(`/api/documents/${doc.id}`);
      if(sessions.get(doc.id)!==session || session.saving || session.saveAttempt!==saveAttempt || doc.revision!==revision)continue;
      if(remote.revision!==revision || session.conflict || session.saveUncertain){
        reconcileSavedRevision(session,remote);
      }
      retainDraft(session);
    }
    refreshSaveStatus();if(state.doc)reader.retryPage();else await refreshHomeIfVisible();
    $('#connection-status').hidden=true;
    if([...sessions.values()].some(s=>s.conflict))toast('有文档出现保存冲突，请切换到对应标签核对草稿。',true);
    startExplorerReceiver();
  }catch(error){showError(error);}finally{button.disabled=false;}
}
$('#retry-connection').addEventListener('click', reconnect);
window.addEventListener('online',()=>{
  if(!serviceReady||!$('#connection-status').hidden)reconnect();
});
boot().catch(error => {
  if(error instanceof Error)error.requiresReconnect=true;
  showError(error);
  if (!serviceReady && /版本过旧/.test(error?.message || '')) {
    $('#connection-status span').textContent = error.message;
    $('#connection-status').hidden = false;
  }
});
import {configureColorSampler} from './color-sampler.js';
