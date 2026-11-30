import {localizeCanvasLabel} from './ui-language.js';
/** Offscreen card measurements use the same page size and note lane as the current view. */
export function readingLaneMetrics(viewportWidth,view={}) {
  const side=view.translation?.mode==='side';
  const paired=!side&&view.readingMode==='double';
  const ratio=view.translation?.sideColumnRatio;
  const slot=viewportWidth*(side&&Number.isFinite(ratio)&&ratio>0?ratio:paired?.25:.5);
  return {paired,slot,modeScale:2*slot/viewportWidth};
}

/** Both renditions share page geometry, resource budgets and the text renderer. */
export function createPageSurface(geometry, index, revision = null) {
  const el=document.createElement('div');
  el.className=revision ? 'translation-page' : 'pdf-page';
  el.dataset.pageIndex=index;
  el.setAttribute('aria-label', `${revision?'译文第':'第'} ${index+1} 页`);
  const layer=className=>Object.assign(document.createElement('div'),{className});
  const label=Object.assign(document.createElement('span'),{className:'pdf-page-label',textContent:String(index+1)});
  const bitmap=layer('pdf-bitmap-layer'), text=layer('pdf-text-layer');
  const marks=layer(revision?'translation-marks':'pdf-annotation-layer');
  const search=layer('pdf-search-layer');
  search.setAttribute('aria-hidden','true');
  const status=layer('pdf-page-status'), textStatus=layer('pdf-text-status');
  status.textContent='等待渲染…';localizeCanvasLabel(status);textStatus.hidden=true;
  el.append(label,bitmap,text,marks,search,status,textStatus);
  return {index,geometry,el,bitmap,text,marks,search,status,textStatus,revision,
    searchVersion:-1,words:null,highlightGeometry:new Map(),textLoaded:false,textEmpty:false,
    textController:null,textFailed:false,tileFailures:new Set(),tileFailureGeneration:-1,
    tileErrorNotified:false,tiles:new Map(),wanted:new Set()};
}

export function pageResourcePath(documentId, page, resource) {
  const variant=page.revision?`/translations/${encodeURIComponent(page.revision)}`:'';
  return `/api/documents/${encodeURIComponent(documentId)}${variant}/page/${page.index}/${resource}`;
}
