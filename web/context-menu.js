import {readingClient} from './view-rotation.js';
import {svgSource,transferImageFiles,SVG_TYPE} from './image-formats.js';
import {hasAnnotationContent} from './annotation-editor.js';
const editableSelector='input:not([type=checkbox]):not([type=range]),textarea,[contenteditable="true"]';
const leafType='application/x-leafnote-source';

/** Host-owned clipboard commands; LeafNote still owns rich editing and its history. */
export function createContextMenu({workspace,getSession,getSelectedImage,clipboard,controlClipboard,isBlocked,onError,addTabCommands,onRemoveRecent,standaloneAt,onStandalone,onAdoptAi,onRelink,onDetach,onViewImage,onDetail,sourceAt,positionLinks=()=>null,aiScopeAt,onHideAiScope,isTranslationTarget=()=>false}) {
  const menu=document.createElement('div');menu.id='app-context-menu';menu.role='menu';menu.popover='manual';
  menu.hidden=true;document.body.append(menu);let context=null;
  let lastTranslationTarget=null, pasteKey=null;
  window.addEventListener('pointerdown',event=>{
    pasteKey=null;
    lastTranslationTarget=isTranslationTarget(event.target)?event.target:null;
  },true);
  const readingTranslation=target=>isTranslationTarget(target) || (lastTranslationTarget?.isConnected &&
    isTranslationTarget(lastTranslationTarget) && !target.closest?.(editableSelector));
  function hide(restoreFocus=false){
    if(menu.matches(':popover-open'))menu.hidePopover();menu.hidden=true;
    if(restoreFocus&&context?.focus?.isConnected)context.focus.focus({preventScroll:true});
  }
  function capture(target) {
    const edit=target.closest(editableSelector),focus=edit||document.activeElement,selection=getSelection();
    const range=selection?.rangeCount?selection.getRangeAt(0).cloneRange():null;
    return {target,edit,focus,range,text:selection?.toString()||'',session:getSession(),
      value:edit?.isContentEditable?edit.innerHTML:edit?.value,start:edit?.selectionStart,end:edit?.selectionEnd};
  }
  function restore(c,unchanged=false){
    if(c.session!==getSession() || !c.target.isConnected)throw new Error('原编辑位置已关闭，请重新选择后操作。');
    if(unchanged&&c.edit&&(c.edit.isContentEditable?c.edit.innerHTML:c.edit.value)!==c.value)throw new Error('文字已变化，已保留原内容。');
    c.focus?.focus?.({preventScroll:true});
    if(c.edit&&!c.edit.isContentEditable){if(c.start!=null)c.edit.setSelectionRange(c.start,c.end);}
    else if(c.range){const selection=getSelection();selection.removeAllRanges();selection.addRange(c.range);}
  }
  async function copyText(c,cut){
    restore(c);const data=new DataTransfer();
    if(c.edit?.isContentEditable)c.edit.dispatchEvent(new ClipboardEvent('copy',{clipboardData:data,bubbles:true,cancelable:true}));
    if(!data.types.length)data.setData('text/plain',c.edit&&!c.edit.isContentEditable?c.edit.value.slice(c.start,c.end):c.text);
    const formats={};for(const type of data.types)if(['text/plain','text/html',leafType].includes(type)){
      const mime=type===leafType?'web '+type:type;formats[mime]=new Blob([data.getData(type)],{type});
    }
    await navigator.clipboard.write([new ClipboardItem(formats)]);
    if(!cut)return;
    restore(c,true);
    if(c.edit?.isContentEditable)c.edit.dispatchEvent(new ClipboardEvent('cut',{clipboardData:new DataTransfer(),bubbles:true,cancelable:true}));
    else document.execCommand('delete');
  }
  async function pasteText(c){
    let items;
    try { items=await navigator.clipboard.read(); }
    catch(error){
      restore(c,true);
      if(c.edit.matches('.rich-editor') && (window.__pdfNoterOpenFilesToken || window.pdfNoterLinux)){
        c.session.editor.pasteExplorerImages();return;
      }
      if(c.edit.isContentEditable && window.__pdfNoterOpenFilesToken){
        if(await clipboard().paste(undefined,undefined,{onlyFiles:true}))return;
      }
      throw error;
    }
    restore(c,true);
    const data=new DataTransfer();
    for(const item of items)for(const type of item.types){
      if(['text/plain','text/html','web '+leafType].includes(type))data.setData(type.replace(/^web /,''),await (await item.getType(type)).text());
      else if(type===SVG_TYPE || (type==='image/png' && !item.types.includes(SVG_TYPE)))data.items.add(new File([await item.getType(type)],type===SVG_TYPE?'image.svg':'image.png',{type}));
    }
    restore(c,true);
    if(c.edit.matches('.rich-editor')){
      if(!data.types.length && (window.__pdfNoterOpenFilesToken || window.pdfNoterLinux))c.session.editor.pasteExplorerImages();
      else c.edit.dispatchEvent(new ClipboardEvent('paste',{clipboardData:data,bubbles:true,cancelable:true}));
      return;
    }
    if(!data.getData('text/plain').trim()){
      if(data.files.length){await clipboard().paste(undefined,data);return;}
      if(!data.getData('text/html') && !data.getData(leafType) && c.edit.isContentEditable && window.__pdfNoterOpenFilesToken){
        await clipboard().paste(undefined,data,{onlyFiles:true});return;
      }
    }
    if(c.edit.isContentEditable)c.edit.dispatchEvent(new ClipboardEvent('paste',{clipboardData:data,bubbles:true,cancelable:true}));
    else document.execCommand('insertText',false,data.getData('text/plain'));
  }
  function add(label,command,enabled,action){
    const button=document.createElement('button');button.type='button';button.role='menuitem';button.dataset.command=command;button.textContent=label;button.disabled=!enabled;
    button.addEventListener('pointerdown',event=>event.preventDefault());
    button.addEventListener('click',()=>{hide();Promise.resolve().then(action).catch(onError);});menu.append(button);
  }
  function addContentCommands(c,event){
    const {target}=c;
    if(isTranslationTarget(target)){
      add('复制','copy',!!c.text,()=>copyText(c,false));return;
    }
    const object=target.closest('.image-object'),id=object?.dataset.id;
    const link=target.closest('.position-link'),linkNote=c.session.notes.find(n=>n.type==='link'&&n.id===link?.dataset.noteId);
    const card=target.closest('.note-card,#annotation-composer,.position-link');
    const directId=card?.dataset.noteId || card?.dataset.id || id;
    const source=directId?null:sourceAt?.(target,event);
    const ownerId=directId||source?.id;
    // Capture group membership before link actions or menu focus alter it.
    const members=!c.edit && controlClipboard?.selection(target);
    if(members?.length){
      const run=method=>()=>{if(c.session===getSession())return controlClipboard[method](members);};
      add('复制控件','copy-control',true,run('copy'));
      add('原位复制','duplicate-control',true,run('duplicate'));
    }
    if(ownerId && c.session.notes.some(n=>n.id===ownerId && n.ai))
      add('转为普通批注','adopt-ai-note',true,()=>onAdoptAi(c.session,ownerId));
    if(linkNote){
      const actions=positionLinks()?.context(linkNote);
      const run=action=>()=>{if(c.session===getSession()&&c.session.notes.includes(linkNote))action?.();};
      add('打开链接','open-link',!!actions,run(actions?.open));
      add('重新定位','retarget-link',!!actions&&!positionLinks()?.active,run(actions?.retarget));
      add('编辑说明','link-description',!!actions&&!positionLinks()?.active,run(actions?.edit));
      add('删除','delete-link',!!actions&&!positionLinks()?.active,run(actions?.remove));
    }else if(id){
      const note=c.session.notes.find(n=>n.id===id),hasBody=!!note&&hasAnnotationContent(note);
      const run=action=>()=>{if(c.session===getSession()&&c.session.notes.some(n=>n.id===id))action(id);};
      add('查看原图','view-original-image',!!note?.assetId,()=>{if(c.session===getSession()&&c.session.notes.includes(note))return onViewImage(note);});
      add('重新链接','image-relink',!!note,run(onRelink));
      add('断开链接','image-detach',!!note?.positionLinkId||hasBody,run(onDetach));
      for(const [label,command,cut,withCaption] of [['复制图片','image-copy',false,false],['连同批注复制','image-copy-with-caption',false,true],['剪切图片','image-cut',true,false],['连同批注剪切','image-cut-with-caption',true,true]])
        add(label,command,!withCaption||hasBody,()=>clipboard().copy(id,{cut,withCaption}));
    }else{
      const writable=c.edit&&!c.edit.readOnly&&!c.edit.disabled,selected=c.edit&&!c.edit.isContentEditable?c.end>c.start:!!c.text||!!c.edit;
      add('剪切','cut',!!writable&&selected,()=>copyText(c,true));
      add('复制','copy',selected,()=>copyText(c,false));
    }
    // Freeze the drop target now, before the menu or an asynchronous read changes focus.
    c.point=readingClient(event);
    if(!c.edit&&workspace.viewport.contains(target)&&controlClipboard?.available&&!c.session.viewState?.cleanReading)
      add('粘贴控件','paste-control',true,()=>{if(c.session===getSession())return controlClipboard.pasteSaved(c.point);});
    const aiScope=workspace.viewport.contains(target)&&aiScopeAt?.(c.point.clientX,c.point.clientY);
    if(aiScope)add('收起此 AI 范围','hide-ai-scope',true,()=>{if(c.session===getSession())onHideAiScope(aiScope.id);});
    if(!linkNote)add('粘贴','paste',!!(c.edit&&!c.edit.readOnly&&!c.edit.disabled)||!!c.session.doc&&!c.session.viewState?.cleanReading,()=>{
      if(c.session===getSession())return c.edit&&!c.edit.readOnly?pasteText(c):pasteAt(c.point);
    });
    const standalone=standaloneAt?.(target,c.point);
    if(!linkNote&&target.closest('#canvas-sheet')) add('无源批注','standalone-note',!!standalone,()=>{if(c.session===getSession())onStandalone(c.session,standalone);});
    const linkSource=positionLinks()?.blankAt(target,c.point);
    if(linkSource)add('创建链接','create-link',!positionLinks().active,()=>{if(c.session===getSession())positionLinks().start(c.session,linkSource);});
    if(linkSource)add('创建对象链接','create-object-link',!positionLinks().active,()=>{if(c.session===getSession())positionLinks().start(c.session,linkSource,true);});
    const cell=target.closest('.rich-editor td,.rich-editor th');
    const detailId=ownerId || source?.detailId;
    if(onDetail&&detailId&&c.session.notes.some(n=>n.id===detailId&&!n.inkOnly))
      add('详情','object-detail',true,()=>onDetail(c.session,detailId));
    if(cell)add('表格操作…','table-tools',true,()=>{restore(c);const e=new MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:event.clientX,clientY:event.clientY});e.pdfNoterTableMenu=true;target.dispatchEvent(e);});
  }
  function open(event,keyboard=false){
    if(event.pdfNoterTableMenu)return;
    event.preventDefault();event.stopImmediatePropagation();hide();if(isBlocked())return;
    const target=event.target instanceof Element?event.target:document.body;
    const tab=target.closest('#document-tabs .pdf-tab');
    const recent=target.closest('#document-list .recent-row');
    menu.replaceChildren();
    if(tab){
      context={focus:document.activeElement};
      addTabCommands(tab.dataset.id,add);
    }else if(recent){
      const opener=recent.querySelector('.recent-row-open');
      context={focus:opener};
      add('移出列表','remove-recent',true,()=>{
        opener.focus({preventScroll:true});
        return onRemoveRecent(recent.dataset.id);
      });
    }else{
      context=capture(target);
      addContentCommands(context,event);
    }
    if(!menu.childElementCount)return;
    context.scrollLeft=workspace.viewport.scrollLeft;
    context.scrollTop=workspace.viewport.scrollTop;
    menu.hidden=false;menu.showPopover();const scale=workspace.uiScale,rect=menu.getBoundingClientRect();
    const x=event.clientX||target.getBoundingClientRect().left,y=event.clientY||target.getBoundingClientRect().bottom;
    menu.style.left=`${Math.max(4,Math.min(x,innerWidth-rect.width-4))/scale}px`;menu.style.top=`${Math.max(4,Math.min(y,innerHeight-rect.height-4))/scale}px`;
    if((tab||recent)&&keyboard)menu.querySelector('button:not(:disabled)')?.focus({preventScroll:true});
  }
  window.addEventListener('contextmenu',open,true);
  window.addEventListener('pointerdown',event=>{if(!menu.hidden&&!menu.contains(event.target))hide();},true);
  window.addEventListener('blur',()=>{pasteKey=null;hide();});
  workspace.viewport.addEventListener('scroll',()=>{
    if(!menu.hidden&&(context.scrollLeft!==workspace.viewport.scrollLeft||context.scrollTop!==workspace.viewport.scrollTop))hide();
  },{passive:true});
  window.addEventListener('keydown',event=>{
    if(event.key.toLowerCase()!=='v' || event.target.closest?.(editableSelector))pasteKey=null;
    if(isBlocked())return;
    if(!menu.hidden){
      if(event.key==='Escape'){event.preventDefault();event.stopImmediatePropagation();hide(true);return;}
      if(['ArrowUp','ArrowDown','Home','End'].includes(event.key)){
        event.preventDefault();event.stopImmediatePropagation();const buttons=[...menu.querySelectorAll('button:not(:disabled)')],index=buttons.indexOf(document.activeElement);
        buttons[event.key==='Home'?0:event.key==='End'?buttons.length-1:(index+(event.key==='ArrowUp'?-1:1)+buttons.length)%buttons.length]?.focus();return;
      }
    }
    if(event.key==='ContextMenu'||(event.key==='F10'&&event.shiftKey)){
      event.preventDefault();event.stopImmediatePropagation();const target=document.activeElement,rect=target.getBoundingClientRect();open({target,clientX:rect.left+10,clientY:rect.top+20,preventDefault(){},stopImmediatePropagation(){}},true);return;
    }
    if(!(event.ctrlKey||event.metaKey)||event.altKey||event.shiftKey||event.isComposing||event.target.closest(editableSelector))return;
    // The owned desktop guard forwards physical Ctrl+D as Ctrl+F8 to avoid
    // Chromium consuming it as the bookmark command before DOM dispatch.
    const rawKey=event.key.toLowerCase();
    const key=rawKey==='f8' && window.__pdfNoterOpenFilesToken?'d':rawKey,image=getSelectedImage();
    if(readingTranslation(event.target)&&['c','x','v'].includes(key)){
      if(key!=='c')event.preventDefault();
      return;
    }
    if(['c','d'].includes(key)&&getSelection()?.isCollapsed!==false){
      const members=controlClipboard?.selection();
      if(members?.length){
        event.preventDefault();event.stopImmediatePropagation();
        if(!event.repeat)Promise.resolve().then(()=>key==='c'?controlClipboard.copy(members):controlClipboard.duplicate(members)).catch(onError);
        return;
      }
    }
    if(['c','x'].includes(key)&&image&&getSelection()?.isCollapsed!==false){event.preventDefault();event.stopImmediatePropagation();clipboard().copy(image.id,{cut:key==='x'}).catch(onError);}
    if(key==='v'&&getSession().doc&&!getSession().viewState?.cleanReading)pasteKey={session:getSession(),handled:false};
  },true);
  // Let Chromium deliver the trusted paste event first. Some Windows clipboard
  // formats produce no DOM event at all; keyup handles that same gesture once.
  window.addEventListener('keyup',event=>{
    if(event.key.toLowerCase()!=='v' || !pasteKey)return;
    if(pasteKey.handled){pasteKey=null;return;}
    const gesture=pasteKey;
    pasteKey.handled=true;
    setTimeout(()=>{if(pasteKey===gesture)pasteKey=null;},300);
    if(pasteKey.session===getSession() && !isBlocked() && !readingTranslation(event.target) && !event.target.closest?.(editableSelector))
      pasteAt().catch(onError);
  },true);
  window.addEventListener('paste',event=>{
    if(event.defaultPrevented||isBlocked()||readingTranslation(event.target)||!getSession().doc)return;
    const data=event.clipboardData, plain=data?.getData('text/plain').trim();
    const files=transferImageFiles(data);
    const editor=event.target.closest?.(editableSelector);
    if(editor?.matches('.rich-editor'))return;
    if(!editor && getSession().viewState?.cleanReading)return;
    if(editor){
      const fileLabel=files.length && (data.types.includes('text/uri-list') || files.some(f=>f.name===plain));
      if(!files.length || (plain && (!fileLabel || data.getData('text/html'))))return;
    }else if(!files.length && !svgSource(plain) && !event.isTrusted && !data?.getData('application/x-pdf-noter-controls'))return;
    event.preventDefault();event.stopImmediatePropagation();
    if(event.isTrusted && pasteKey){
      if(pasteKey.handled || pasteKey.session!==getSession())return;
      pasteKey.handled=true;
    }
    if(editor){clipboard().paste(undefined,data,{native:event.isTrusted}).catch(onError);return;}
    pasteAt(undefined,data,event.isTrusted).catch(onError);
  },true);
  async function pasteAt(point,data,native=true){
    const session=getSession();
    if(!controlClipboard?.available)return clipboard().paste(point,data,{native});
    // Chromium revokes a paste event's DataTransfer at the first await.
    let frozen;
    if(data){
      frozen=new DataTransfer();
      for(const type of data.types)if(type!=='Files')frozen.setData(type,data.getData(type));
      for(const file of data.files)frozen.items.add(file);
    }
    if(await controlClipboard.paste(point,frozen,native) || session!==getSession())return;
    if(frozen?.getData('text/plain') && !frozen.files.length && !svgSource(frozen.getData('text/plain'))){
      // Explorer can expose only a filename here. The owned reader's file
      // clipboard remains authoritative for this case.
      if(native)return clipboard().paste(point,frozen,{native,onlyFiles:true});
      return;
    }
    return clipboard().paste(point,frozen,{native});
  }
  return {hide};
}
