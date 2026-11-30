import {createCatalog,localeNames} from './language-catalog.js';

let catalog=createCatalog(), language='zh-CN', packageRevision=null, serial=0, cancelLoad=null, serialSave=Promise.resolve();
export const uiText=(source,...args)=>catalog.bySource(source,args);
export const uiKey=(key,source,...args)=>catalog.byKey(key,source,args);
export const languageInfo=()=>({language,revision:packageRevision});
const roots='head>title,dialog,#browser-access-notice,#shell-toolbar,#document-tabs,#recent-page,#outline-panel,#selection-popover,#annotation-popover,#welcome,#notes-empty,#connection-status,#toast,#relink-toast,#translation-panel,#display-options-panel,#minimap-options-panel,#annotation-composer,#app-context-menu,#pdf-search-panel,.highlight-picker,.highlight-range-controls,[data-language-surface],[role="menu"],[role="alert"]';
const privateContent='[contenteditable]:not([contenteditable="false"]),[translate="no"],script,style,svg,textarea,[contenteditable="true"],.tab-name,.recent-row-open strong,.recent-path,.outline-title,.search-result>span,.ai-version-summary,.note-list-row b,.annotation-quote blockquote,.bookx-entries strong,.bookx-entries code,.highlight-choice-quote,.highlight-choice-comment,.bookx-entry-path,#translation-report-body details blockquote,#translation-report-body details>p,.flowchart-editor-preview,#ocr-document,#translation-prompt,.rich-editor,.flowchart-render,.annotation-content';
const attrs=['aria-label','title','placeholder','data-placeholder','aria-description'];
const records=new WeakMap();
let guards=null;
const surfaces=new Map(), work=new Set();
let frame=0;

function localizeValue(node,name,actual,write,key) {
  if(!actual)return;
  const record=records.get(node)?.[name];
  const original=record?.display===actual?record.source:actual;
  const source=original.trim();
  const translated=key?uiKey(key,source):catalog.render(source);
  const display=translated===source?original:original.replace(source,()=>translated);
  if(record||display!==actual){
    let bag=records.get(node);
    if(!bag){bag=Object.create(null);records.set(node,bag);}
    bag[name]={display,source:original};
    if(display!==actual)write(display);
  }
}

function applyNode(node){
  if(node.nodeType===Node.TEXT_NODE){
    const parent=node.parentElement;
    if(parent&&!parent.closest(privateContent))localizeValue(node,'text',node.data,value=>{node.data=value;},parent.dataset.localeKey);
    return;
  }
  if(node.nodeType!==Node.ELEMENT_NODE)return;
  // The selected language names, user attachments and paths retain their own spelling.
  if(node.closest(privateContent)){
    if(node.matches('.rich-editor,textarea')&&!node.closest('[translate="no"]'))for(const key of ['aria-label','placeholder','data-placeholder'])
      localizeValue(node,key,node.getAttribute(key),value=>node.setAttribute(key,value));
    return;
  }
  for(const key of attrs){
    if((node.matches('.document-tab,.recent-row-open')&&key==='title')||!node.hasAttribute(key))continue;
    localizeValue(node,key,node.getAttribute(key),value=>node.setAttribute(key,value));
  }
  if(node.shadowRoot)registerSurface(node.shadowRoot);
  // A card metadata slot contains the user's excerpt. Only localize its own attributes.
  if(!node.matches('.card-meta-slot'))for(const child of node.childNodes)work.add(child);
}

function schedule(node){
  if(node)work.add(node);
  if(!frame&&work.size)frame=requestAnimationFrame(flush);
}
function flush(){
  frame=0;
  const end=performance.now()+5;
  for(const node of work){
    work.delete(node);
    if(node.isConnected)applyNode(node);
    if(performance.now()>=end)break;
  }
  if(work.size)schedule();
}
function registerSurface(root){
  if(surfaces.has(root))return;
  const observer=new MutationObserver(mutations=>{
    for(const mutation of mutations){
      if(mutation.type!=='attributes'&&mutation.target.parentElement?.closest(privateContent))continue;
      if(mutation.type==='childList'){for(const node of mutation.addedNodes)schedule(node);}
      else schedule(mutation.target);
    }
  });
  observer.observe(root,{subtree:true,attributes:true,attributeFilter:attrs,childList:true,characterData:true});
  surfaces.set(root,observer);
  if(root instanceof ShadowRoot){for(const node of root.childNodes)schedule(node);}
  else schedule(root);
}
const canvasLabels='.card-drag-strip,.card-type,.card-meta-slot,.card-page,.pdf-page-status,.pdf-text-status';
export function localizeCanvasLabel(element){
  if(language!=='zh-CN')schedule(element);
}
function watch(){
  for(const el of document.querySelectorAll(canvasLabels))schedule(el);
  for(const [node,observer] of surfaces)if(!node.isConnected){observer.disconnect();surfaces.delete(node);}
  if(!guards){
    guards=new MutationObserver(mutations=>{
      for(const mutation of mutations)for(const node of mutation.addedNodes)
        if(node.nodeType===Node.ELEMENT_NODE&&node.matches(roots))registerSurface(node);
      for(const [root,observer] of surfaces)if(!root.isConnected){observer.disconnect();surfaces.delete(root);}
    });
    for(const node of [document.body,document.querySelector('#notes-board')].filter(Boolean))guards.observe(node,{childList:true});
  }
  for(const root of document.querySelectorAll(roots)){
    if(!root.parentElement?.closest(roots))registerSurface(root);
  }
  for(const root of surfaces.keys()){
    if(root instanceof ShadowRoot)for(const child of root.childNodes)schedule(child);
    else schedule(root);
  }
}

// Explicitly register a dynamically mounted UI host outside the usual chrome
// (including an open ShadowRoot). User-controlled subtrees use translate="no".
export function registerLanguageSurface(root){
  if(root instanceof Element)root.dataset.languageSurface='';
  if(guards)registerSurface(root);
}
function backgroundLoad(locale,onProgress){
  if(locale==='zh-CN')return Promise.resolve({messages:[],revision:null});
  return new Promise((resolve,reject)=>{
    const worker=new Worker(new URL('./ui-language-worker.js',import.meta.url),{type:'module'});
    function done(callback,payload){worker.terminate();if(cancelLoad===cancel)cancelLoad=null;callback(payload);}
    function cancel(){done(reject,new DOMException('Superseded','AbortError'));}
    cancelLoad=cancel;
    worker.onmessage=({data})=>{
      if(data.progress){onProgress(data.progress);return;}
      if(!data.messages){done(reject,Error('Language pack unavailable'));return;}
      done(resolve,data);
    };
    worker.onerror=()=>done(reject,Error('Language pack unavailable'));
    worker.postMessage(locale);
  });
}

export async function switchLanguage(locale,{save,progress=()=>{}}={}){
  if(!Object.hasOwn(localeNames,locale))throw Error('Unknown language');
  const ticket=++serial;
  cancelLoad?.();
  const update=value=>{if(ticket===serial)progress(value);};
  update(10);
  try{
    const loaded=await backgroundLoad(locale,update);
    const nextCatalog=createCatalog(loaded.messages);
    const commit=serialSave.then(async()=>{
      if(ticket!==serial)return false;
      update(85);
      if(save)await save(locale);
      language=locale;catalog=nextCatalog;packageRevision=loaded.revision;
      document.documentElement.lang=locale;
      if(guards||locale!=='zh-CN')watch();
      document.dispatchEvent(new CustomEvent('pdf-noter-language',{detail:languageInfo()}));
      update(100);
      return true;
    });
    serialSave=commit.catch(()=>{});
    return await commit;
  }catch(error){
    if(ticket!==serial||error.name==='AbortError')return false;
    throw error;
  }
}

