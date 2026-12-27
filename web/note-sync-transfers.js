import {createTransferView} from './transfer-progress.js';
import {uiText} from './ui-language.js';

const actions={fetch:'获取',pull:'拉取',push:'推送',download:'下载笔记',open:'自动拉取',close:'自动推送'};
const popupDuration=15000;

function name(job) {
  const key=job.automatic && job.action==='pull' ? 'open'
    : job.automatic && job.action==='push' ? 'close' : job.action;
  return uiText(actions[key]||'笔记同步');
}

// One lightweight request per tick for the detached worker, even with many PDFs.
// The normal document poll remains responsible for notices, conflicts and apply.
export function issueTitle(issue) {
  if(issue.kind==='permission')return uiText('本机文件权限不足');
  if(issue.kind==='space')return uiText('本机磁盘空间不足');
  return uiText(issue.kind==='auth'?'互联认证失败':issue.kind==='certificate'?'证书校验失败':
    issue.kind==='address'?'服务地址异常':'互联离线');
}

export function retryLabel(issue,waiting,pushes=0,compact=false) {
  const parts=[];
  if(waiting)parts.push(uiText('待同步 {0} 项',waiting)+(pushes?'（'+uiText('待推送 {0} 项',pushes)+'）':''));
  if(issue.retryAt===null)parts.push(uiText('自动重试已暂停'));
  else if(waiting){
    const time=new Date(issue.retryAt);
    const label=[time.getHours(),time.getMinutes(),time.getSeconds()].map(n=>String(n).padStart(2,'0')).join(':');
    parts.push(issue.retryAt>Date.now()?uiText('{0} 自动重试',label):uiText('正在重新连接…'));
  }
  if(compact&&parts.length>1){
    const time=parts.pop();
    return parts.join(' · ')+'\n'+time;
  }
  return parts.join(' · ');
}

export function createSyncTransfers({api,history,library,current,owner,settled,sessions,reconnect}) {
  const inHistory=createTransferView(), inLibrary=createTransferView(), floating=createTransferView(),applying=createTransferView();
  const stack=document.getElementById('pdf-open-progress');
  const toolbar=document.getElementById('sync-toolbar');
  const backgroundPanel=history.querySelector('[data-background-transfer]');
  const notices=document.getElementById('sync-incoming');
  // Keep permanent merge notices and their close buttons above the transient stack.
  const layout=new ResizeObserver(([entry])=>{
    const height=entry.borderBoxSize[0]?.blockSize||0;
    notices.style.setProperty('--transfer-height',Math.ceil(height)+'px');
  });
  layout.observe(stack);
  let enabled=false, jobs=[], reading=false, timer, generation=0, libraryStage='';
  const forDoc=s=>jobs.find(j=>j.doc && j.doc===s?.doc?.id);
  // A job has one corner notification, even across stage changes, retries and
  // opening/closing the history dialog. Expiry never stops the worker or polling.
  const popups=new Map();
  function progressHost(key){
    if(history.open)return backgroundPanel;
    if(!popups.has(key)){
      const timeout=setTimeout(()=>{
        popups.set(key,null);
        paint();
      },popupDuration);
      popups.set(key,timeout);
    }
    return popups.get(key)===null?null:stack;
  }
  function showDirection(action){
    const direction=action==='push'?'up':action==='pull'?'down':'';
    if((toolbar.dataset.direction||'')===direction)return;
    if(direction){
      toolbar.dataset.direction=direction;
      toolbar.setAttribute('aria-description',uiText(actions[action]));
    }else{
      delete toolbar.dataset.direction;
      toolbar.removeAttribute('aria-description');
    }
  }
  let anonymous=true;
  const lastTabs=new Map();
  function label(job){
    const live=sessions.get(job.doc);
    if(!anonymous)return live?.doc.name||job.name||'PDF';
    if(live)return 'PDF '+([...sessions.keys()].indexOf(job.doc)+1);
    const slot=lastTabs.get(job.doc) || job.slot;
    return slot?uiText('PDF {0}（已关闭）',slot):uiText('后台 PDF');
  }
  const alert=document.createElement('div');
  alert.id='sync-offline';alert.className='sync-offline-panel';
  alert.innerHTML='<div><strong></strong><small></small></div><button class="panel-action" type="button"></button><button type="button" class="dismiss">×</button>';
  const retry=alert.querySelector('.panel-action'),dismiss=alert.querySelector('.dismiss');
  let selected=null;
  const dismissed=new Set();
  dismiss.onclick=()=>{if(selected)dismissed.add(selected.connectionIssue.since);paint();};
  retry.onclick=async()=>{
    if(!selected||retry.disabled)return;
    retry.disabled=true;
    try{await reconnect({jobId:selected.id},selected);}
    finally{retry.disabled=false;}
  };
  function paintOffline(active,download) {
    const waiting=jobs.filter(j=>j.connectionIssue);
    for(const id of dismissed)if(!waiting.some(j=>j.connectionIssue.since===id))dismissed.delete(id);
    selected=waiting.find(j=>!dismissed.has(j.connectionIssue.since));
    if(!enabled||!selected||active?.connectionIssue||download?.connectionIssue){alert.remove();return;}
    const issue=selected.connectionIssue;
    const group=waiting.filter(j=>j.connectionIssue.since===issue.since);
    alert.querySelector('strong').textContent=issueTitle(issue)+' · '+label(selected);
    alert.querySelector('small').textContent=retryLabel(issue,group.length,group.filter(j=>j.action==='push').length,true);
    alert.title=issue.message;
    retry.textContent=uiText(issue.kind==='permission'&&selected.action==='download'?'更换位置':
      issue.jobId?'重试任务':'立即重连');
    retry.disabled=group.some(j=>j.state==='running');
    dismiss.setAttribute('aria-label',uiText('收起提示，保留同步任务'));
    if(!alert.isConnected)stack.append(alert);
  }

  function paint() {
    let order=0;
    for(const id of sessions.keys())lastTabs.set(id,++order);
    const s=history.open?owner():null;
    const active=history.open && enabled && s ? forDoc(s) : null;
    const saving=history.open && enabled && s && (s.syncSubmitting || s.syncApplying);
    const applies=enabled?[...sessions.values()].filter(tab=>tab.syncApplying):[];
    for(const [key,timeout] of popups){
      if(applies.includes(key)||jobs.some(j=>j.id===key))continue;
      clearTimeout(timeout);
      popups.delete(key);
    }
    const applyingElsewhere=applies.find(tab=>s!==tab);
    applying(applyingElsewhere?progressHost(applyingElsewhere):null,uiText('笔记同步'),{stage:'apply'},'',applyingElsewhere?label({doc:applyingElsewhere.doc.id}):'');
    if(saving){
      inHistory(history.querySelector('[data-transfer]'),uiText(actions[s.syncSubmitting]||'笔记同步'),
        {stage:s.syncApplying?'apply':'prepare'},'',label({doc:s.doc.id}));
    }else if(active&&(!active.connectionIssue||active.state==='running')){
      inHistory(history.querySelector('[data-transfer]'),name(active),active.progress||{stage:active.state},'',label(active));
    }else inHistory(null);
    const download=library.open && jobs.find(j=>j.action==='download');
    if(library.open && enabled && (libraryStage || download&&!download.connectionIssue)){
      inLibrary(library.querySelector('[data-transfer]'),uiText('远端笔记'),
        libraryStage ? {stage:libraryStage} : download.progress||{stage:download.state},'',download?label(download):'');
    }else inLibrary(null);
    paintOffline(active,download);
    const background=jobs.filter(j=>j!==active && j!==download && j.state!=='retry' && !j.connectionIssue);
    const job=background[0];
    const tab=current();
    toolbar.toggleAttribute('hidden',!(enabled&&(tab||job||applyingElsewhere)));
    // Use the logical job direction. A push can internally fetch remote refs.
    const running=jobs.find(j=>j.state==='running');
    showDirection(enabled&&(running?.action||tab?.syncSubmitting));
    if(history.open&&!s&&!job&&!applyingElsewhere)history.close();
    if(!enabled || !job){floating(null);return;}
    const extra=background.length>1 ? uiText('另有 {0} 项等待执行',background.length-1) : '';
    floating(progressHost(job.id),name(job),job.progress||{stage:job.state},extra,label(job));
  }
  async function read(){
    if(reading || !enabled)return;
    reading=true;
    const ticket=generation;
    let delay=0;
    try {
      const data=await api('/api/sync/transfers'+(anonymous?'':'?names=1'));
      if(!enabled || ticket!==generation)return;
      const previous=jobs;
      jobs=data.jobs;
      paint();
      const ids=new Set(jobs.map(j=>j.id));
      for(const id of new Set(previous.filter(j=>j.doc && !ids.has(j.id)).map(j=>j.doc)))settled(id);
      if(jobs.some(j=>j.state==='running'))delay=200;
      else if(jobs.some(j=>j.state==='queued'&&!j.connectionIssue))delay=550;
      else if(jobs.length){
        const next=jobs.reduce((time,j)=>j.retryAt===null?time:Math.min(time,j.retryAt),Infinity);
        delay=Math.max(700,Math.min(8000,next-Date.now()));
      }
    } catch {
      // A missed status read is never a reason to re-submit a transfer.
      delay=2500;
      paint();
    } finally {
      reading=false;
      if(enabled && ticket!==generation)wake();
      else if(enabled && delay)timer=setTimeout(read,delay);
    }
  }
  function wake(){
    clearTimeout(timer);
    generation++;
    if(enabled && !reading)read();
  }
  function enable(value){
    enabled=!!value;
    if(!enabled){jobs=[];libraryStage='';}
    paint();
    wake();
  }
  history.addEventListener('close',paint);
  library.addEventListener('close',paint);
  window.addEventListener('online',()=>{
    if(enabled&&jobs.some(j=>j.connectionIssue?.kind==='offline'))reconnect({online:true});
  });
  return {
    enable,paint,wake,
    setAnonymousMode(value){anonymous=value;paint();wake();},
    observe(list){
      if(enabled && !reading && list?.some(j=>['queued','running','retry','blocked'].includes(j.state)
        && !jobs.some(row=>row.id===j.id)))wake();
    },
    libraryStage(stage){libraryStage=stage;paint();}
  };
}
