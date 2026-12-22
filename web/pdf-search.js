import {searchObjects} from './search-objects.js';
import {prepareReplacement} from './search-replace.js';
import {createObjectSearchMarks} from './search-object-marks.js';
import {uiText,languageInfo} from './ui-language.js';

const categories = {pdf:'PDF 原文',cards:'批注框',links:'链接'};
export function searchCursorForPage(results,pageIndex,nextPage,complete){
  // Results arrive in page order. A partial batch can already include the
  // first hit on this page even before the whole server snapshot is drained.
  if(!complete && nextPage<=pageIndex && (results.at(-1)?.pageIndex??-1)<pageIndex)return null;
  let low=0,high=results.length;
  while(low<high){
    const mid=Math.floor((low+high)/2);
    if(results[mid].pageIndex<pageIndex)low=mid+1;else high=mid;
  }
  return results[low]?.pageIndex===pageIndex?{selected:low,gap:null}:{selected:-1,gap:low};
}
function adjacentResult(s,direction){
  const n=s.results.length;
  if(!n)return null;
  if(s.selected>=0)return (s.selected+direction+n)%n;
  if(s.gap==null)return direction<0?n-1:0;
  if(direction<0)return Math.max(0,s.gap-1);
  if(s.gap<n)return s.gap;
  return s.status==='complete'?n-1:null;
}

/** Search jobs and their results belong to the initiating document session. */
export function createPdfSearch({workspace,reader,getSession,api,isBlocked,onNavigate,replaceNotes,objectNode,icon}) {
  const button=document.querySelector('#pdf-search-button'),panel=document.createElement('section');
  panel.id='pdf-search-panel';panel.hidden=true;panel.setAttribute('aria-label','搜索当前 PDF');
  panel.innerHTML=`<form class="pdf-search-form"><div class="search-heading"><strong>搜索当前 PDF</strong><button type="button" class="search-close" aria-label="关闭搜索">×</button></div>
    <div class="search-query-row"><input id="pdf-search-query" type="search" maxlength="256" placeholder="搜索文字…" aria-label="PDF 搜索文字" required><button type="button" class="search-match-option" data-option="caseSensitive" title="区分大小写" aria-label="区分大小写" aria-pressed="false">Aa</button><button type="button" class="search-match-option" data-option="wholeWord" title="全词匹配" aria-label="全词匹配" aria-pressed="false">W</button><button type="submit">搜索</button><button type="button" class="search-stop" disabled>停止</button></div>
    <div class="search-sources" role="group" aria-label="搜索对象">${Object.entries(categories).map(([id,name])=>`<label><input type="checkbox" data-source="${id}">${name}</label>`).join('')}</div>
    <div class="search-range-row"><label><input id="pdf-search-range" type="checkbox">限定页码</label><input id="pdf-search-from" type="number" min="1" value="1" aria-label="搜索起始页" disabled><span>—</span><input id="pdf-search-to" type="number" min="1" value="1" aria-label="搜索结束页" disabled><small>默认全书</small><button type="button" class="search-replace-toggle" aria-expanded="false" aria-controls="search-replace-row">替换…</button></div>
    <div id="search-replace-row" class="search-replace-row" hidden><input id="pdf-replace-value" type="text" autocomplete="off" placeholder="替换为…" aria-label="替换为"><div><button type="button" class="search-replace-find">查找下一处</button><button type="button" class="search-replace-one">替换</button><button type="button" class="search-replace-all">全部替换</button></div></div><p class="search-replace-status" role="status" hidden></p></form>
    <div class="search-progress-track" role="progressbar" aria-label="PDF 搜索进度" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0" hidden><span></span></div>
    <div class="search-status-row"><span class="search-progress" role="status" aria-live="polite">输入文字开始搜索</span><button type="button" class="search-previous" aria-label="上一个搜索结果" disabled>↑</button><button type="button" class="search-next" aria-label="下一个搜索结果" disabled>↓</button></div>
    <small class="search-criteria" hidden></small><div class="search-results" role="list" aria-label="搜索结果"></div><div class="search-list-pages"><button type="button" class="search-list-previous">前 100 项</button><span></span><button type="button" class="search-list-next">后 100 项</button></div>`;
  document.body.append(panel);
  const $=s=>panel.querySelector(s),query=$('#pdf-search-query'),from=$('#pdf-search-from'),to=$('#pdf-search-to'),range=$('#pdf-search-range');
  let active=null,listPage=0,lastListKey='',immersiveSnapshot=null;
  const empty=[];
  const marks=createObjectSearchMarks(document.querySelector('#notes-board'),objectNode,index=>select(index,{navigate:false}));
  const data=session=>session.search ||= {query:'',caseSensitive:false,wholeWord:false,limited:false,from:1,to:session.doc.pageCount,results:[],selected:-1,status:'idle',scannedPages:0,totalPages:0,run:null,last:null,command:0,serial:0};
  const post=(url,body={})=>api(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  function criteria(s, count) {
    return {query:s.query,caseSensitive:s.caseSensitive,wholeWord:s.wholeWord,limited:s.limited,
      pdf:s.pdf!==false,cards:!!s.cards,links:!!s.links,
      startPage:s.limited?Number(s.from)-1:0,endPage:s.limited?Number(s.to)-1:count-1};
  }
  function matches(a,b){return !!b && Object.keys(a).every(key=>a[key]===b[key]);}
  function action(s, draft) {
    if(!matches(draft,s.last))return '搜索';
    return s.status==='cancelled'?'继续':'重搜';
  }
  function describe(c) {
    const flags=[c.caseSensitive?'Aa':'',c.wholeWord?'W':''].filter(Boolean).join('/');
    const scope=Object.keys(categories).filter(k=>c[k]).map(k=>uiText(categories[k])).join(languageInfo().language==='en'?', ':'、');
    const range=c.limited?uiText('第 {0}–{1} 页',c.startPage+1,c.endPage+1):uiText('全书');
    return uiText('上次搜索「{0}」 · {1}{2} · {3}',c.query,range,flags?' · '+flags:'',scope);
  }
  function positionPanel(){
    if(panel.hidden)return;
    const scale=Number(document.body.dataset.uiScale)||1;
    const maxHeight=Math.max(1,innerHeight/scale-24),maxWidth=Math.max(1,innerWidth/scale-28);
    panel.style.maxHeight=`${maxHeight}px`;
    panel.style.maxWidth=`${maxWidth}px`;
    const size=active?.search?.panelSize;
    panel.style.width=size?.width?`${Math.min(size.width,maxWidth)}px`:'';
    panel.style.height=size?.height?`${Math.min(size.height,maxHeight)}px`:'';
    panel.classList.toggle('search-sized',!!size?.height);
    const position=active?.search?.panelPosition;
    const top=position?.top??workspace.getBoundingClientRect().top/scale+48;
    panel.style.top=`${Math.max(12,Math.min(top,innerHeight/scale-panel.offsetHeight-12))}px`;
    panel.style.right=`${Math.max(14,Math.min(position?.right??14,innerWidth/scale-panel.offsetWidth-14))}px`;
  }
  function highlight(){
    const s=active?.search,rows=panel.hidden?empty:s?.results||empty,selected=s?.selected??-1;
    reader.setSearchResults(rows,selected);marks.update(rows,selected);
  }
  function render(){
    if(!active?.doc)return;const s=data(active),running=!!s.run&&!s.run.stopping;
    $('button[type=submit]').textContent=action(s,criteria(s,active.doc.pageCount));
    for(const input of panel.querySelectorAll('[data-source]'))
      input.checked=s[input.dataset.source]??(input.dataset.source==='pdf');
    $('button[type=submit]').disabled=s.pdf===false&&!s.cards&&!s.links;
    const eligible=s.pdf===false&&(s.cards||s.links),expanded=!!(s.replaceOpen&&eligible);
    const toggle=$('.search-replace-toggle');
    toggle.disabled=!eligible;toggle.setAttribute('aria-expanded',String(expanded));$('.search-replace-row').hidden=!expanded;
    for(const actionButton of panel.querySelectorAll('.search-replace-row button'))actionButton.disabled=!s.query||!!s.replacing;
    const message=$('.search-replace-status');message.hidden=!s.replaceMessage;message.textContent=s.replaceMessage||'';
    const summary=$('.search-criteria');summary.translate=false;summary.hidden=!s.last;summary.textContent=s.last?describe(s.last):'';
    for(const control of panel.querySelectorAll('.search-match-option'))control.setAttribute('aria-pressed',String(!!s[control.dataset.option]));
    $('.search-stop').disabled=!running;
    $('.search-previous').disabled=adjacentResult(s,-1)==null;
    $('.search-next').disabled=adjacentResult(s,1)==null;
    const state=s.status==='running'?uiText('搜索中 {0}/{1} 页',s.scannedPages,s.totalPages):
      uiText(s.status==='cancelled'?'已停止':s.status==='error'?'搜索失败':s.status==='complete'?'搜索完成':'输入文字开始搜索');
    const progress=$('.search-progress-track'),fraction=s.totalPages>0?Math.max(0,Math.min(1,s.scannedPages/s.totalPages)):0;
    progress.hidden=s.status==='idle';progress.setAttribute('aria-valuenow',String(Math.round(fraction*100)));
    progress.setAttribute('aria-valuetext',uiText('{0}/{1} 页',s.scannedPages,s.totalPages));progress.firstElementChild.style.transform=`scaleX(${fraction})`;
    const gap=s.gap>0 && s.gap<s.results.length ?
      uiText('，当前位置在第 {0} 和 {1} 处之间',s.gap,s.gap+1):
      s.gap>0 && s.status==='running'?uiText('，当前位置在第 {0} 处之后',s.gap):'';
    const cursor=s.selected>=0?uiText('，当前 {0}',s.selected+1):gap;
    const matches=s.status==='idle'?'':' '+uiText('· {0} 处{1}',s.results.length,cursor);
    $('.search-progress').textContent=s.error||state+matches+(s.truncated?' '+uiText('· 结果已达上限，请缩小页码范围'):'');
    listPage=Math.min(listPage,Math.max(0,Math.ceil(s.results.length/100)-1));
    const key=`${active.doc.id}:${s.serial}:${s.results.length}:${s.selected}:${listPage}`;
    if(lastListKey===key){positionPanel();return;}lastListKey=key;
    const list=$('.search-results'),refocus=list.contains(document.activeElement);list.replaceChildren();
    s.results.slice(listPage*100,(listPage+1)*100).forEach((hit,i)=>{const index=listPage*100+i,row=document.createElement('button');row.type='button';row.className='search-result'+(index===s.selected?' selected':'');row.dataset.resultIndex=index;row.setAttribute('role','listitem');
      const page=document.createElement('b'),text=document.createElement('span');
      const kind=hit.target?.part||'pdf';row.dataset.kind=kind;
      page.textContent=uiText('{0}. 第 {1} 页 · {2}',index+1,hit.pageIndex+1,uiText(kind==='link'?'链接':kind==='card'?'批注框':'原文'));
      if(icon)page.insertAdjacentHTML('afterbegin',icon(kind==='link'?'arrow':kind==='card'?'note':'file'));
      text.textContent=hit.text||s.last?.query;row.append(page,text);row.addEventListener('click',()=>select(index));list.append(row);});
    if(refocus)list.querySelector('.selected')?.focus({preventScroll:true});
    $('.search-list-pages').hidden=s.results.length<=100;$('.search-list-pages span').textContent=`${listPage+1}/${Math.max(1,Math.ceil(s.results.length/100))}`;
    $('.search-list-previous').disabled=listPage===0;$('.search-list-next').disabled=(listPage+1)*100>=s.results.length;
    positionPanel();
  }
  function revealSelected(){
    const list=$('.search-results'),row=list.querySelector('.search-result.selected');if(!row)return;
    // Only scroll this list. scrollIntoView can move the PDF workspace and the
    // outer application too, particularly under software zoom.
    const top=row.offsetTop,bottom=top+row.offsetHeight;
    if(row.offsetHeight>list.clientHeight||top<list.scrollTop)list.scrollTop=Math.max(0,top-2);
    else if(bottom>list.scrollTop+list.clientHeight)list.scrollTop=bottom-list.clientHeight+2;
  }
  function select(index,{navigate=true}={}){
    if(!active||active!==getSession()||isBlocked())return false;const s=data(active);if(!s.results.length)return false;
    const next=(index+s.results.length)%s.results.length;
    const selectHit=()=>{
      s.replaceAtEnd=false;
      s.pendingCursor=false;s.gap=null;s.selected=next;listPage=Math.floor(next/100);
      highlight();render();revealSelected();marks.reveal(next);
    };
    if(navigate)return onNavigate(s.results[next],active,selectHit)!==false;
    selectHit();return true;
  }
  function step(direction){
    if(!active)return;
    const s=data(active);
    const index=adjacentResult(s,direction);
    return index!=null && select(index);
  }
  function initializeCursor(s){
    if(!s.pendingCursor||panel.hidden||reader.document?.id!==active?.doc?.id)return false;
    const cursor=searchCursorForPage(s.results,reader.currentPage,s.nextPage,s.status==='complete');
    if(!cursor)return false;
    Object.assign(s,cursor,{pendingCursor:false});
    if(s.selected>=0)listPage=Math.floor(s.selected/100);
    return s.selected>=0;
  }
  function updateVisible(session,paint=false){
    if(session!==active||session!==getSession()||panel.hidden)return;
    if(paint)highlight();
    render();
  }
  function accept(session,run,result){
    const s=data(session);
    if(result.documentId!==session.doc.id || result.id!==run.id || result.nextOffset!==run.offset+result.results.length)
      throw Error('搜索结果与当前请求不匹配。');
    s.results.push(...result.results.map(hit=>hit.objectIndex===undefined?hit:s.objectHits[hit.objectIndex]));
    run.offset=result.nextOffset;
    const drained=run.offset===result.resultCount;
    if(drained){
      // Only acknowledge whole PDF pages after their last result reached this tab.
      s.nextPage=result.nextPage;s.safeLength=s.results.length;
      s.scannedPages=result.scannedPages;s.truncated=!!result.truncated;
    }
    if(drained && result.status!=='running'){
      s.status=result.status==='error'?'cancelled':result.truncated||s.nextPage>s.last.endPage?'complete':result.status;
      s.error=result.error||'';s.run=null;
    }
    const initialized=session===active&&session===getSession()&&initializeCursor(s);
    updateVisible(session,!!result.results.length||initialized||!s.run);
    if(initialized)revealSelected();
    return drained;
  }
  function failed(session,run,error){
    const s=data(session);if(s.run!==run)return;
    s.run=null;
    if(!run.id)s.status=run.previousStatus;
    if(run.id){
      const discarded=s.results.length>s.safeLength;
      s.results.length=s.safeLength;
      if(s.selected>=s.safeLength || (discarded && s.gap!=null && s.gap>=s.safeLength))Object.assign(s,{selected:-1,gap:null,pendingCursor:true});
      s.status='cancelled';
    }
    s.error=error.message;updateVisible(session,true);
  }
  async function poll(session,run){
    const s=data(session);
    try{
      const result=await api('/api/searches/'+run.id+'?after='+run.offset);
      if(s.run!==run||run.stopping)return;
      const drained=accept(session,run,result);
      if(s.run===run)run.timer=setTimeout(()=>poll(session,run),drained?120:0);
    }catch(error){if(!run.stopping)failed(session,run,error);}
  }
  function stop(session=active){
    const s=session?.search,run=s?.run;
    if(!run)return;
    if(run.stopping)return run.stopping;
    clearTimeout(run.timer);
    run.stopping=(async()=>{
      try{
        await run.ready;
        if(s.run!==run)return;
        // Cancel freezes the server's completed-page checkpoint under the worker lock.
        let result=await post('/api/searches/'+run.id+'/cancel');
        if(run.offset)result=await api('/api/searches/'+run.id+'?after='+run.offset);
        while(s.run===run){
          if(accept(session,run,result))break;
          result=await api('/api/searches/'+run.id+'?after='+run.offset);
        }
      }catch(error){failed(session,run,error);}
    })();
    s.status='cancelled';updateVisible(session);
    return run.stopping;
  }
  async function start(){
    if(!active?.doc||active!==getSession()||isBlocked())return;
    const session=active,s=data(session),c=criteria(s,session.doc.pageCount);
    if(!c.query)return query.focus();
    if(!c.pdf&&!c.cards&&!c.links)return;
    if(!Number.isInteger(c.startPage)||!Number.isInteger(c.endPage)||c.startPage<0||c.endPage<c.startPage||c.endPage>=session.doc.pageCount){
      $('.search-progress').textContent=uiText('页码范围须为 1–{0}，起始页不能大于结束页。',session.doc.pageCount);return;
    }
    const resume=action(s,c)==='继续',command=++s.command;
    if(s.run)await stop(session);
    if(s.command!==command||active!==session||session!==getSession()||panel.hidden)return;
    if(resume&&s.status==='complete'){render();return;}
    const continuing=resume && matches(c,s.last) && s.status==='cancelled';
    const payload={query:c.query,caseSensitive:c.caseSensitive,wholeWord:c.wholeWord,startPage:c.startPage,endPage:c.endPage};
    const objectHits=continuing?s.objectHits:searchObjects(session,reader,c);
    if(!c.pdf)payload.includePdf=false;
    if(objectHits?.length)payload.objectPositions=objectHits.map(hit=>[hit.pageIndex,hit.y]);
    if(continuing)Object.assign(payload,{resumePage:s.nextPage,previousResults:s.results.length});
    const run={id:null,offset:0,timer:0,stopping:null,previousStatus:s.status};s.run=run;
    run.ready=post('/api/documents/'+session.doc.id+'/search',payload).then(job=>{
      run.id=job.id;
      if(!continuing){
        Object.assign(s,{last:c,objectHits,results:[],selected:-1,gap:null,pendingCursor:true,nextPage:c.startPage,safeLength:0,
          scannedPages:0,totalPages:c.endPage-c.startPage+1,serial:s.serial+1,truncated:false});
        s.replaceAtEnd=false;
        if(session===active)listPage=0;
      }
      s.status=run.stopping?'cancelled':'running';s.error='';
      updateVisible(session,!continuing);
    });
    updateVisible(session);
    try{await run.ready;if(!run.stopping && s.run===run)poll(session,run);}
    catch(error){failed(session,run,error);}
  }
  function open(){
    if(isBlocked())return;
    if(!getSession().doc){document.querySelector('#recent-search')?.focus();return;}
    if(active!==getSession())activate();panel.hidden=false;button.setAttribute('aria-expanded','true');initializeCursor(data(active));highlight();render();revealSelected();query.focus();query.select();
  }
  function openReplace(){
    if(isBlocked()||document.querySelector('dialog[open]')||!getSession()?.doc)return;
    open();
    const s=data(active);
    if(s.pdf!==false||!s.cards&&!s.links){
      s.replaceMessage=uiText('要替换，请取消勾选 PDF 原文，并勾选批注框或链接。');
    }else{
      s.replaceOpen=true;s.replaceMessage='';
    }
    render();
    if(s.replaceOpen)$('#pdf-replace-value').focus();
  }
  function refreshObjectResults(session,c){
    const s=data(session),all=searchObjects(session,reader,c),pages=c.endPage-c.startPage+1;
    Object.assign(s,{last:c,objectHits:all,results:all.slice(0,5000),truncated:all.length>5000,status:'complete',
      selected:-1,gap:null,pendingCursor:true,serial:s.serial+1,nextPage:c.endPage+1,safeLength:Math.min(5000,all.length),
      scannedPages:pages,totalPages:pages,error:''});
    initializeCursor(s);listPage=Math.max(0,Math.floor(s.selected/100));
    highlight();render();
  }
  async function replace(all){
    if(!active||active!==getSession()||isBlocked())return;
    const session=active,s=data(session),c=criteria(s,session.doc.pageCount);
    if(!s.replaceOpen||s.replacing||c.pdf||!c.cards&&!c.links||!c.query)return;
    if(!Number.isInteger(c.startPage)||!Number.isInteger(c.endPage)||c.startPage<0||c.endPage<c.startPage||c.endPage>=session.doc.pageCount){
      s.replaceMessage=uiText('页码范围须为 1–{0}，起始页不能大于结束页。',session.doc.pageCount);render();return;
    }
    const command=++s.command,replacement=s.replaceValue||'';
    const activeRequest=()=>!panel.hidden&&active===session&&getSession()===session&&s.command===command&&s.replaceOpen&&
      !isBlocked()&&matches(criteria(s,session.doc.pageCount),c)&&replacement===(s.replaceValue||'');
    s.replacing=true;s.replaceMessage='';render();
    try{
      if(s.run)await stop(session);
      if(!activeRequest())return;
      let hit,nextId;
      const result=await replaceNotes(session,valid=>{
        if(!activeRequest()||!valid())return null;
        if(!all){
          if(!matches(c,s.last)||s.status!=='complete'){
            s.replaceAtEnd=false;refreshObjectResults(session,c);
          }
          if(s.replaceAtEnd)return null;
          const index=s.selected>=0?s.selected:adjacentResult(s,1);
          hit=s.results[index];
          if(!hit)return null;
          nextId=s.results.slice(index+1).find(row=>row.noteId!==hit.noteId)?.noteId;
        }
        return prepareReplacement(session,reader,c,replacement,{current:hit,valid:()=>activeRequest()&&valid()});
      },activeRequest);
      if(!activeRequest())return;
      if(!result){s.replaceMessage=uiText('请重新查找要替换的位置。');return;}
      refreshObjectResults(session,c);
      if(result.stale){s.replaceMessage=uiText('文字已更改，请确认新的搜索结果。');return;}
      if(hit){
        const same=s.results.find(row=>row.noteId===hit.noteId);
        // Ignore occurrences inside the just-inserted text, even when it
        // contains the query. Deletion can move the next match to this offset.
        const resume=hit.end+(same?same.fieldText.length-hit.fieldText.length:0);
        let next=s.results.findIndex(row=>row.noteId===hit.noteId&&row.start>=resume);
        if(next<0&&nextId)next=s.results.findIndex(row=>row.noteId===nextId);
        if(next>=0)select(next);
        else {s.selected=-1;s.gap=null;s.replaceAtEnd=true;highlight();}
      }
      else s.replaceAtEnd=false;
      s.replaceMessage=uiText('已替换 {0} 处',result.count);
      if(result.skipped)s.replaceMessage+=' · '+uiText('已跳过 {0} 处跨文本结构或无法可靠映射的匹配',result.skipped);
    }catch(error){
      if(activeRequest())s.replaceMessage=error.message;
    }finally{s.replacing=false;if(active===session&&!panel.hidden)render();}
  }
  function findNext(direction=1){
    if(!active)return;
    const s=data(active);
    if(!matches(criteria(s,active.doc.pageCount),s.last)){start();return;}
    step(direction);
  }
  function close(){if(active?.search)active.search.command++;stop();panel.hidden=true;button.setAttribute('aria-expanded','false');highlight();}
  function deactivate(){if(active?.search)active.search.command++;stop();active=null;panel.hidden=true;button.disabled=true;button.setAttribute('aria-expanded','false');highlight();}
  function activate(){
    if(active!==getSession())deactivate();active=getSession();button.disabled=!active.doc;if(!active.doc)return;
    const s=data(active);query.value=s.query;$('#pdf-replace-value').value=s.replaceValue||'';range.checked=s.limited;from.value=s.from;to.value=s.to;from.max=to.max=active.doc.pageCount;from.disabled=to.disabled=!s.limited;listPage=Math.max(0,Math.floor(s.selected/100));render();
  }
  function editForm(){
    if(active?.doc && active===getSession()){
      if(data(active).replacing)data(active).command++;
      Object.assign(data(active),{query:query.value,limited:range.checked,from:from.value,to:to.value,replaceMessage:'',replaceAtEnd:false});
      render();
    }
  }
  for(const input of [query,from,to])input.addEventListener('input',editForm);
  for (const input of panel.querySelectorAll('[data-source]')) input.addEventListener('change',()=>{
    if (active?.doc && active===getSession()) {
      const s=data(active);if(s.replacing)s.command++;s[input.dataset.source]=input.checked;s.replaceMessage='';s.replaceAtEnd=false;
      if(s.pdf!==false||!s.cards&&!s.links)s.replaceOpen=false;
      render();
    }
  });
  for(const control of panel.querySelectorAll('.search-match-option'))control.addEventListener('click',()=>{
    if(!active?.doc||active!==getSession())return;
    const s=data(active),key=control.dataset.option;if(s.replacing)s.command++;s[key]=!s[key];s.replaceAtEnd=false;s.replaceMessage='';render();
  });
  $('.pdf-search-form').addEventListener('submit',event=>{event.preventDefault();start();});
  $('.search-close').addEventListener('click',close);$('.search-stop').addEventListener('click',()=>{if(active?.search)active.search.command++;stop();});
  $('.search-replace-toggle').addEventListener('click',()=>{const s=data(active);if(s.replaceOpen){if(s.replacing)s.command++;s.replaceOpen=false;s.replaceMessage='';render();}else openReplace();});
  $('#pdf-replace-value').addEventListener('input',event=>{if(active){const s=data(active);if(s.replacing)s.command++;s.replaceValue=event.target.value;s.replaceMessage='';render();}});
  $('#pdf-replace-value').addEventListener('keydown',event=>{if(event.key==='Enter'&&!event.isComposing){event.preventDefault();replace(false);}});
  $('.search-replace-one').addEventListener('click',()=>replace(false));$('.search-replace-all').addEventListener('click',()=>replace(true));
  $('.search-replace-find').addEventListener('click',()=>findNext());
  $('.search-previous').addEventListener('click',()=>step(-1));$('.search-next').addEventListener('click',()=>step(1));
  $('.search-list-previous').addEventListener('click',()=>{listPage--;render();});$('.search-list-next').addEventListener('click',()=>{listPage++;render();});
  range.addEventListener('change',()=>{from.disabled=to.disabled=!range.checked;editForm();});button.addEventListener('click',()=>panel.hidden?open():close());
  const heading=$('.search-heading');
  let panelDrag=null;
  heading.addEventListener('pointerdown',event=>{
    if(event.button!==0 || !event.isPrimary || event.target.closest('button') || !active?.doc)return;
    const rect=panel.getBoundingClientRect(),scale=Number(document.body.dataset.uiScale)||1;
    panelDrag={session:active,id:event.pointerId,scale,x:event.clientX,y:event.clientY,
      right:(innerWidth-rect.right)/scale,top:rect.top/scale,previous:active.search.panelPosition};
    event.preventDefault();heading.setPointerCapture(event.pointerId);
  });
  heading.addEventListener('pointermove',event=>{
    const d=panelDrag;
    if(!d || d.id!==event.pointerId || d.session!==active || panel.hidden)return;
    active.search.panelPosition={
      right:Math.max(14,Math.min(d.right+(d.x-event.clientX)/d.scale,innerWidth/d.scale-panel.offsetWidth-14)),
      top:Math.max(12,Math.min(d.top+(event.clientY-d.y)/d.scale,innerHeight/d.scale-panel.offsetHeight-12))
    };
    positionPanel();
  });
  heading.addEventListener('pointercancel',()=>{
    if(panelDrag?.session===active){active.search.panelPosition=panelDrag.previous;positionPanel();}
  });
  heading.addEventListener('lostpointercapture',()=>{panelDrag=null;});
  for(const edge of ['w','s','sw']){
    const handle=document.createElement('span');
    handle.className='search-resize search-resize-'+edge;handle.ariaHidden='true';panel.append(handle);
    let drag=null;
    handle.addEventListener('pointerdown',e=>{
      if(e.button!==0||!active)return;
      const rect=panel.getBoundingClientRect();
      drag={session:active,x:e.clientX,y:e.clientY,w:rect.width,h:rect.height,
        scale:rect.width/panel.offsetWidth,previous:active.search.panelSize};
      e.preventDefault();e.stopPropagation();handle.setPointerCapture(e.pointerId);
    });
    handle.addEventListener('pointermove',e=>{
      if(!drag||drag.session!==active||panel.hidden)return;
      const {x,y,w,h,scale,previous}=drag,size={...previous};
      const position=active.search.panelPosition;
      const maxWidth=innerWidth/scale-14-(position?parseFloat(panel.style.right):14);
      const maxHeight=innerHeight/scale-12-(position?parseFloat(panel.style.top):12);
      if(edge.includes('w'))size.width=Math.min(maxWidth,Math.max(270,(w+x-e.clientX)/scale));
      if(edge.includes('s'))size.height=Math.min(maxHeight,Math.max(200,(h+e.clientY-y)/scale));
      active.search.panelSize=size;positionPanel();
    });
    handle.addEventListener('pointercancel',()=>{if(drag?.session===active){active.search.panelSize=drag.previous;positionPanel();}});
    handle.addEventListener('lostpointercapture',()=>{drag=null;});
  }
  document.addEventListener('pdf-noter-language',()=>{
    const list=$('.search-results'),top=list.scrollTop;
    lastListKey='';render();list.scrollTop=top;
  });
  new ResizeObserver(positionPanel).observe(workspace);
  window.addEventListener('resize',positionPanel);
  window.addEventListener('pdf-noter-replace',openReplace);
  window.addEventListener('keydown',event=>{
    if(event.isComposing||event.keyCode===229)return;
    if(event.ctrlKey&&!event.metaKey&&!event.shiftKey&&!event.altKey&&['h','f7'].includes(event.key.toLowerCase())){
      event.preventDefault();event.stopImmediatePropagation();openReplace();return;
    }
    if(!event.ctrlKey&&!event.metaKey&&!event.altKey&&['F3','F24'].includes(event.key)&&getSession()?.doc&&!document.querySelector('dialog[open]')){
      event.preventDefault();event.stopImmediatePropagation();if(panel.hidden)open();findNext(event.shiftKey?-1:1);return;
    }
    if((event.ctrlKey||event.metaKey)&&event.key.toLowerCase()==='f'){event.preventDefault();event.stopImmediatePropagation();if(!document.querySelector('dialog[open]'))open();}
    else if(!panel.hidden&&!event.isComposing&&event.keyCode!==229 &&
      ['ArrowUp','ArrowDown'].includes(event.key)&&panel.contains(event.target)&&!event.target.matches('input[type="number"]')){
      event.preventDefault();event.stopImmediatePropagation();step(event.key==='ArrowUp'?-1:1);
    }
  },true);
  return {activate,deactivate,open,openReplace,close,get visible(){return !panel.hidden;},setImmersive(enabled){
    if(enabled){if(immersiveSnapshot)return;immersiveSnapshot={session:active,open:!panel.hidden};panel.hidden=true;}
    else {if(!immersiveSnapshot)return;panel.hidden=!(active===immersiveSnapshot.session&&immersiveSnapshot.open);immersiveSnapshot=null;}
    button.setAttribute('aria-expanded',String(!panel.hidden));highlight();if(!panel.hidden){initializeCursor(data(active));highlight();render();revealSelected();}
  },selectFromPage(index){
    if(panel.hidden||active?.doc?.id!==reader.document?.id||!Number.isInteger(index)||index<0||index>=(active?.search?.results.length||0))return false;
    return select(index,{navigate:false});
  }};
}
