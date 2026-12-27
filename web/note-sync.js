import {changeText,conflictView,drawCommits,drawLibrary} from './note-sync-views.js';
import {uiText} from './ui-language.js';
import {createSyncTransfers,issueTitle,retryLabel} from './note-sync-transfers.js';
import {transferSummary} from './transfer-progress.js';
import {createSyncDevices} from './note-sync-devices.js';

const $=id=>document.getElementById(id);
function setupTokenField(post,preferences){
  const dialog=$('settings-dialog'),input=$('sync-token'),url=$('sync-url');
  const view=$('sync-token-view'),copy=$('sync-token-copy'),message=$('sync-token-message');
  let serial=0,fromStore=false;
  function hide(clear=false){
    ++serial;
    if(clear||fromStore)input.value='';
    fromStore=false;
    input.type='password';
    view.setAttribute('aria-pressed','false');
    view.title='查看令牌';view.setAttribute('aria-label',view.title);
    message.textContent='';
  }
  async function useToken(reveal){
    if(reveal&&input.type==='text'){hide();return;}
    const ticket=++serial, cfg=preferences();
    message.textContent='';
    try{
      let value=input.value;
      if(!value){
        if(!cfg?.hasToken||url.value.trim()!==cfg.url)throw new Error('请先输入令牌或保存当前远端设置。');
        const data=await post('/api/sync/token',{url:cfg.url});
        if(ticket!==serial||!dialog.open||!cfg.experimental||url.value.trim()!==cfg.url)return;
        value=data.token;
        if(reveal)fromStore=true;
      }
      if(reveal){
        input.value=value;input.type='text';
        view.setAttribute('aria-pressed','true');
        view.title='隐藏令牌';view.setAttribute('aria-label',view.title);
      }else{
        try{await navigator.clipboard.writeText(value);}
        catch{throw new Error('复制失败，请查看令牌后手动复制。');}
        if(ticket===serial)message.textContent='令牌已复制。';
      }
    }catch(error){if(ticket===serial)message.textContent=error.message;}
  }
  view.onclick=()=>useToken(true);
  copy.onclick=()=>useToken(false);
  input.addEventListener('input',()=>{++serial;fromStore=false;message.textContent='';});
  url.addEventListener('input',()=>hide());
  $('sync-enable').addEventListener('change',()=>hide(true));
  dialog.addEventListener('close',()=>hide(true));
  window.addEventListener('blur',()=>hide());
  new MutationObserver(()=>{if($('settings-sync').hidden)hide();})
    .observe($('settings-sync'),{attributes:true,attributeFilter:['hidden']});
  return {reset:()=>hide(true),typed:()=>fromStore?'':input.value};
}
const phaseText={disabled:'实验性同步已关闭',unbound:'未连接远端',idle:'就绪',pendingApply:'已收到远端更新，等待应用',conflict:'需要解决冲突',error:'同步失败',queued:'后台任务已排队'};
export function createNoteSync({api,current,sessions,prepare,safe,reload,navigate,openPdf,pick,fail,notify,lockChanged}) {
  const binding=$('sync-binding'),history=$('sync-history'),library=$('sync-library'),notices=$('sync-incoming');
  let prefs=null,bindingSession=null,historySession=null,libraryRequest=0,preferencesWrite=Promise.resolve();
  const commitHost=history.querySelector('[data-history]');
  let commitRevision='',stopWatchingCommits;
  history.addEventListener('close',()=>{
    if(history.open)return;
    stopWatchingCommits?.();
    stopWatchingCommits=null;
    commitRevision='';
    commitHost.replaceChildren();
    historySession=null;
  });
  const pending=new Set(),acknowledging=new Set(),registered=new WeakSet(),downloads=new Set();
  const post=(path,data={},options={})=>api(path,{...options,method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)});
  const route=(s,method)=>'/api/documents/'+s.doc.id+'/sync/'+method;
  const devices=createSyncDevices({api,post,route,current});
  const tokenField=setupTokenField(post,()=>prefs);
  const isLive=s=>s?.doc&&sessions.get(s.doc.id)===s;
  function syncTarget(){
    const s=current();
    return s.doc&&s.syncBinding?.enabled&&s.syncBinding.configured?s:null;
  }
  const transfers=createSyncTransfers({api,history,library,current:syncTarget,owner:()=>historySession,sessions,reconnect,
    settled:id=>{const s=sessions.get(id);if(s)poll(s);}});
  async function reconnect(body,job=null){
    try{
      if(job?.connectionIssue?.kind==='permission'&&job.action==='download'){
        const result=await pick('save-copy',job.name||'笔记.pdf');
        if(!result?.path)return;
        body={...body,destination:result.path};
      }
      await post('/api/sync/reconnect',body);
    }catch(error){fail(error);}
    finally{
      transfers.wake();
      for(const tab of sessions.values())if(tab.syncState?.connectionIssue)poll(tab);
    }
  }
  $('sync-reconnect').onclick=async e=>{
    if(!historySession?.doc)return;
    const btn=e.currentTarget;
    btn.disabled=true;
    try{await reconnect({documentId:historySession.doc.id});}
    finally{btn.disabled=false;}
  };
  async function enqueue(s,action){
    const data=await post(route(s,'action'),{action,revision:s.doc.revision,tab:[...sessions.keys()].indexOf(s.doc.id)+1});
    if(data.queued)transfers.wake();
  }
  const view=conflictView($('sync-conflicts'),{navigate,fail,decide:async(s,signature,decision)=>{
    s.syncEpoch=(s.syncEpoch||0)+1;
    await post(route(s,'decision'),{id:s.syncState.conflict.id,signature,...decision});
    await refresh(s,false);
  },finish:s=>apply(s,true)});
  function auto(s){return !!(prefs?.experimental&&prefs.autoSync&&s.syncBinding?.enabled&&s.syncBinding.configured);}
  function showSettings(){
    devices.configure(prefs);
    $('sync-enable').checked=!!prefs.experimental;$('sync-preferences').disabled=!prefs.experimental;
    $('sync-url').value=prefs.url||'';$('sync-device').value=prefs.deviceName||'';
    $('sync-auto').checked=!!prefs.autoSync;tokenField.reset();
    $('sync-token').placeholder=prefs.hasToken?'已保存，留空沿用':'粘贴服务端生成的令牌';
  }
  function setStatus(s,data){
    const wasLocked=!!s.syncLocked;
    s.syncState=data;s.syncBinding=data.binding||s.syncBinding;s.syncLocked=!!data.conflict;
    transfers.observe(data.jobs);
    if(data.phase!=='pendingApply')s.syncOpening=false;
    if(isLive(s)){
      if(s.syncLocked&&history.open&&historySession===s)history.close();
      if(wasLocked!==s.syncLocked)lockChanged?.();
      draw();
    }
  }
  function draw(){
    const s=current(),enabled=!!prefs?.experimental;
    $('sync-library-open').hidden=!enabled;
    const offline=s.syncState?.connectionIssue;
    const cloud=$('sync-cloud'),toolbar=$('sync-toolbar');
    cloud.toggleAttribute('hidden',!s.syncBinding?.verified&&!offline);
    toolbar.toggleAttribute('data-disconnected',!!offline);
    const label=offline?issueTitle(offline)+' · '+offline.message:'笔记同步与提交树';
    if(toolbar.title!==label)toolbar.title=label;
    cloud.setAttribute('aria-label',offline?issueTitle(offline):'已连接远端');
    view.show(s,s.syncState?.conflict);
    document.body.classList.toggle('sync-readonly',!!(s.syncLocked||s.syncApplying||s.syncOpening||s.syncReload));
    const visible=[];
    if(enabled)for(const owner of sessions.values())for(const ev of owner.syncState?.events||[]){
      if(!acknowledging.has(ev.id))visible.push({owner,ev});
    }
    const key=visible.map(({owner,ev})=>owner.doc.id+':'+ev.id).join('|');notices.hidden=!visible.length;
    if(notices.dataset.key!==key){
      notices.dataset.key=key;notices.replaceChildren();
      for(const {owner,ev} of visible){
        const row=document.createElement('div');row.className='sync-notice';
        const b=document.createElement('button');b.type='button';b.textContent='×';b.setAttribute('aria-label','关闭此通知');
        b.onclick=async()=>{acknowledging.add(ev.id);draw();try{await post(route(owner,'action'),{action:'ack',eventId:ev.id});await refresh(owner,false);}catch(error){fail(error);}finally{acknowledging.delete(ev.id);draw();}};
        const title=document.createElement('strong');title.textContent=ev.device?'来自 '+ev.device+' 的同步更新':'笔记同步';
        const p=document.createElement('p');
        p.translate=false;
        p.textContent=[uiText(ev.message||''),changeText(ev.changes)].filter(Boolean).join('\n');
        row.append(b,title,p);notices.append(row);
      }
    }
    if(history.open&&historySession){
      const d=historySession.syncState||{},jobs=d.jobs||[];
      const status=history.querySelector('[data-status]'), latest=jobs[0];
      const problem=d.connectionIssue,box=$('sync-connection');
      box.hidden=!problem;
      if(problem){
        box.querySelector('strong').textContent=issueTitle(problem);
        box.querySelector('p').textContent=problem.message+' '+uiText(problem.jobId?'同步任务已保留。':'可继续本地阅读、编辑和保存。');
        $('sync-reconnect').textContent=problem.jobId?'重试任务':'立即重连';
        box.querySelector('small').textContent=retryLabel(problem,d.waiting,d.pendingPushes);
      }
      const busy=jobs.some(j=>j.state==='running'||j.state==='queued'&&!problem);
      const retry=$('sync-apply-retry');
      const issue=historySession.syncApplyError;
      const error=issue?.message||(busy||problem?'':d.error||latest?.error);
      retry.hidden=!issue||!!d.conflict;
      retry.disabled=busy||!!historySession.syncApplying;
      retry.textContent=historySession.syncReload?'重新载入笔记':'重试应用';
      status.textContent=historySession.syncApplying?'正在核对并应用远端更新…':
        issue?'同步未完成':d.phase==='pendingApply'?'等待当前编辑或保存完成后应用更新':
        d.phase==='queued'&&busy?'':phaseText[d.phase]||'';
      if(error)status.append(status.textContent?' · ':'',error);
      else if(d.phase==='idle'&&latest?.state==='done'){
        const summary=transferSummary(latest);
        if(summary)status.append(' · ',summary);
      }
      const commits=d.history||[],numbers=d.historyNumbers||[],revision=JSON.stringify([numbers,commits]);
      if(commitRevision!==revision){
        stopWatchingCommits?.();
        stopWatchingCommits=drawCommits(commitHost,commits,numbers);
        commitRevision=revision;
      }
      for(const b of history.querySelectorAll('[data-action]')){
        const waiting=problem&&jobs.some(j=>j.action===b.dataset.action&&['queued','retry','blocked'].includes(j.state));
        b.disabled=!enabled||!!d.conflict||!!historySession.syncApplying||!!historySession.syncSubmitting||busy||!!historySession.syncReload||!!waiting;
      }
    }
    transfers.paint();
  }
  document.addEventListener('pdf-noter-language',()=>{
    delete notices.dataset.key;
    draw();
  });
  // One application at a time per tab. Only a deliberate retry can re-submit a
  // failed write. Reconcile an ambiguous response by reading the current disk
  // revision before allowing another application.
  function apply(s,finish=false){
    if(s.syncOperation)return s.syncOperation;
    if(!isLive(s)||s.closePending||s.closing||!finish&&!safe(s))return;
    s.syncApplyError=null;s.syncApplying=true;
    s.syncEpoch=(s.syncEpoch||0)+1;
    s.syncOperation=Promise.resolve().then(async()=>{
      let submitted=false;
      try{
        if(!s.syncReload){
          if(!finish)await prepare(s);
          if(!isLive(s)||s.closePending&&!finish)return;
          submitted=true;
          const data=await post(route(s,finish?'finish':'action'),
            finish?{revision:s.doc.revision,id:s.syncState.conflict?.id}:{action:'apply',revision:s.doc.revision},{timeoutMs:600000});
          submitted=false;
          s.syncReload=!!data.applied;
        }
        if(s.syncReload&&isLive(s)){
          await reload(s);s.syncReload=false;
        }
        await refresh(s,false);
      }catch(error){
        if(finish&&error.status===409)await refresh(s,false).catch(()=>{});
        if(submitted&&(error.kind==='timeout'||error.kind==='network'||error.status>=500)){
          s.syncReload=true;
          try{
            const live=await api('/api/documents/'+s.doc.id,{retries:0});
            if(live.revision===s.doc.revision && error.status>=500)s.syncReload=false;
          }catch{}
        }
        s.syncApplyError={message:error.message||'应用更新失败',tip:s.syncState?.pending};
        throw error;
      }
    }).finally(()=>{
      s.syncOperation=null;s.syncApplying=false;s.syncOpening=false;
      if(isLive(s))draw();
    });
    draw();
    return s.syncOperation;
  }
  async function refresh(s,allowApply=true){
    if(!s?.doc)return;
    const epoch=s.syncEpoch||0;
    const d=await api(route(s,'status'));
    if(!isLive(s)||epoch!==(s.syncEpoch||0))return;
    setStatus(s,d);
    if(s.syncApplying||s.closing||s.closePending)return;
    if(s.syncApplyError&&!s.syncReload&&(d.conflict||d.pending!==s.syncApplyError.tip)){
      s.syncApplyError=null;draw();
    }
    if(allowApply&&prefs?.experimental&&d.phase==='pendingApply'&&!s.syncReload&&!s.syncApplyError)await apply(s);
  }
  $('sync-apply-retry').onclick=async()=>{
    const s=historySession;
    if(!isLive(s)||s.syncApplying||!prefs?.experimental)return;
    try{
      if(!safe(s))throw new Error('请先结束当前编辑或保存操作。');
      await refresh(s,false);
      if(s.syncReload||s.syncState.phase==='pendingApply')await apply(s);
      else{s.syncApplyError=null;draw();}
    }catch(error){fail(error);}
  };
  function poll(s){
    if(pending.has(s)||s.closing||s.closePending||s.syncApplying)return;
    pending.add(s);
    refresh(s).then(()=>{s.syncPollError='';}).catch(e=>{if(s===current()&&s.syncPollError!==e.message){s.syncPollError=e.message;fail(e);}}).finally(()=>pending.delete(s));
  }
  async function attach(s){
    const status=await api(route(s,'status')+'?open=1');
    if(!isLive(s))s.syncOpening=!!prefs?.experimental&&status.phase==='pendingApply';
    setStatus(s,status);
  }
  function mounted(s){
    if(!isLive(s)||!s.syncOpening)return;
    // A recoverable local save or unfinished edit must be handled before applying any incoming snapshot.
    if(!safe(s)){s.syncOpening=false;draw();return;}
    poll(s);
  }
  async function started(s){
    if(registered.has(s))return;
    registered.add(s);
    if(auto(s)&&!s.syncLocked){await enqueue(s,'open');if(isLive(s))poll(s);}
  }
  function changed(){
    draw();
    for(const s of sessions.values())if(!registered.has(s))started(s).catch(fail);
  }
  async function saveSettings(data){
    prefs=await post('/api/sync/settings',data);
    transfers.enable(prefs.experimental);
    showSettings();
    if(!prefs.experimental){if(history.open)history.close();if(library.open)library.close();libraryRequest++;}
    for(const s of sessions.values())await refresh(s,false);
    draw();$('sync-settings-message').textContent='已保存';
  }
  const update=data=>{preferencesWrite=preferencesWrite.catch(()=>{}).then(()=>saveSettings(data));preferencesWrite.catch(error=>{if(prefs)showSettings();fail(error);});};
  $('sync-enable').onchange=e=>update({experimental:e.target.checked});
  $('sync-settings-save').onclick=()=>{const data={url:$('sync-url').value.trim(),deviceName:$('sync-device').value.trim(),autoSync:$('sync-auto').checked};if(tokenField.typed())data.token=tokenField.typed();update(data);};
  for(const dialog of [binding,history,library])dialog.querySelector('[data-sync-close]').onclick=()=>dialog.close();
  async function editBinding(s){
    if(!prefs?.experimental||!isLive(s))return;
    const d=await api(route(s,'binding'));if(!isLive(s))return;
    bindingSession=s;binding.querySelector('[data-filename]').textContent=s.doc.name;
    $('sync-bound').checked=!!d.enabled;
    for(const key of ['url','path'])binding.querySelector('[name='+key+']').value=d[key]||'';
    const token=binding.querySelector('[name=token]');token.value='';token.placeholder=d.hasToken?'已保存，留空沿用':'使用全局远端时可留空';
    binding.showModal();
  }
  binding.querySelector('form').onsubmit=async e=>{
    e.preventDefault();const s=bindingSession;if(!isLive(s))return;
    const payload=Object.fromEntries(new FormData(e.target));payload.enabled=$('sync-bound').checked;if(!payload.token)delete payload.token;
    try{s.syncBinding=await post(route(s,'binding'),payload);binding.close();await refresh(s,false);}catch(error){fail(error);}
  };
  $('sync-toolbar').onclick=async()=>{
    const s=syncTarget();
    if(s?.syncLocked){$('sync-conflicts').focus();return;}
    // A close-triggered push may outlive the last tab. Keep progress reachable
    // without offering document actions for a different or already closed PDF.
    history.toggleAttribute('data-background-only',!s);
    historySession=s;commitRevision='';history.querySelector('[data-path]').textContent=s?.syncBinding?.path||'';
    history.showModal();draw();
    if(s)try{await refresh(s);}catch(error){fail(error);}
  };
  for(const btn of history.querySelectorAll('[data-action]'))btn.onclick=async()=>{
    const s=historySession;if(!isLive(s)||!prefs?.experimental||s.syncLocked||s.syncApplying||s.syncSubmitting)return;
    s.syncSubmitting=btn.dataset.action;draw();
    try{
      if(btn.dataset.action==='push'){if(!safe(s))throw new Error('请先完成当前编辑操作，再推送。');await prepare(s);}
      await enqueue(s,btn.dataset.action);await refresh(s);
    }catch(error){fail(error);}finally{s.syncSubmitting='';draw();}
  };
  const libraryRetry=$('sync-library-retry');
  async function loadLibrary(){
    if(!library.open)library.showModal();
    const token=++libraryRequest,status=library.querySelector('[data-status]'),tree=library.querySelector('[data-tree]');
    libraryRetry.onclick=loadLibrary;
    libraryRetry.textContent='重新连接';
    libraryRetry.hidden=true;
    tree.replaceChildren();
    tree.scrollTop=0;
    status.textContent='';transfers.libraryStage('tree');
    try{
      const data=await post('/api/sync/tree');if(token!==libraryRequest||!library.open)return;
      status.textContent=data.notes.length?'':'远端还没有笔记。';
      drawLibrary(tree,data.notes,note=>download(note,token).catch(fail));
    }catch(error){if(token===libraryRequest&&library.open){status.textContent=error.message;libraryRetry.hidden=false;}}
    finally{if(token===libraryRequest)transfers.libraryStage('');}
  }
  $('sync-library-open').onclick=loadLibrary;
  libraryRetry.onclick=loadLibrary;
  async function download(note,token,chooseAgain=false){
    let known,destination,jobId;
    const buttons=library.querySelectorAll('[data-tree] button');
    for(const b of buttons)b.disabled=true;
    transfers.libraryStage('locate');
    try{
      libraryRetry.hidden=true;
      known=chooseAgain?{}:await post('/api/sync/locate',{path:note.path,sha256:note.sha256});
      if(!library.open||token!==libraryRequest)return;
      destination=known.pdfPath||(await pick('save-copy',(note.path.split('/').pop()||'笔记').replace(/\.pdf$/i,'')+'.pdf'))?.path;
      if(!destination||token!==libraryRequest)return;
      ({jobId}=await post('/api/sync/download',{path:note.path,destination}));
      transfers.wake();
      if(token===libraryRequest)library.querySelector('[data-status]').textContent=note.path;
    }catch(error){
      if(!library.open||token!==libraryRequest)return;
      library.querySelector('[data-status]').textContent=error.message;
      if(error.status===403||error.status===409){
        libraryRetry.textContent='重新选择保存位置';
        libraryRetry.hidden=false;
        libraryRetry.onclick=()=>download(note,token,true).catch(fail);
      }
      return;
    }finally{
      if(token===libraryRequest)transfers.libraryStage('');
      for(const b of buttons)b.disabled=false;
    }
    if(downloads.has(jobId))return;
    downloads.add(jobId);
    try{await observeDownload(jobId,token,note,destination,known);}
    finally{downloads.delete(jobId);}
  }
  async function observeDownload(jobId,token,note,destination,known){
    let interrupted=false;
    for(;;){
      const job=await api('/api/sync/jobs/'+encodeURIComponent(jobId));
      if(job.state==='done'){
        if(interrupted&&(!library.open||token!==libraryRequest)){
          notify('远端笔记已下载到所选位置。');return;
        }
        if(library.open&&token===libraryRequest)library.close();
        await openPdf(job.pdfPath||destination);
        const s=current();
        if(s.doc?.sourcePath===job.pdfPath||s.doc?.id===known.documentId){
          await post(route(s,'adopt'),{jobId});
          await attach(s);draw();
          if(!s.syncLocked)await enqueue(s,'pull');
        }
        return;
      }
      if(['failed','paused'].includes(job.state)){
        const message=job.error||'下载已暂停，任务保留在本机。';
        if(library.open&&token===libraryRequest)library.querySelector('[data-status]').textContent=message;
        else notify(message);
        return;
      }
      if(job.state==='retry'||job.connectionIssue){
        interrupted=true;
        if(library.open&&token===libraryRequest){
          library.querySelector('[data-status]').textContent=(job.connectionIssue?.message||job.error||'下载中断。')+' '+uiText('下载任务已保留。');
          libraryRetry.textContent=job.connectionIssue?.kind==='permission'?'重新选择保存位置':
            job.connectionIssue?.jobId?'重试任务':'重新连接';
          libraryRetry.hidden=false;
          libraryRetry.onclick=async()=>{libraryRetry.hidden=true;await reconnect({jobId},{...job,name:destination.split(/[\\/]/).pop()});};
        }
      }else if(interrupted&&library.open&&token===libraryRequest){
        libraryRetry.hidden=true;
        library.querySelector('[data-status]').textContent=note.path;
      }
      const delay=job.state==='retry'||job.connectionIssue ? (library.open?2200:8000) : 750;
      await new Promise(resolve=>setTimeout(resolve,delay));
    }
  }
  setInterval(()=>{for(const s of sessions.values())if(s.syncReload||s.syncLocked||prefs?.experimental&&s.syncBinding?.configured&&s.syncBinding.enabled)poll(s);},1700);
  return {auto,changed,attach,mounted,editBinding,detail:devices.show,setAnonymousMode:transfers.setAnonymousMode,get enabled(){return !!prefs?.experimental;},
    async init(){prefs=await api('/api/sync/settings');transfers.enable(prefs.experimental);showSettings();changed();},
    async close(s){if(auto(s)&&!s.syncLocked&&!s.syncReload&&!s.syncApplyError)await enqueue(s,'close');}
  };
}
