import {changeText,conflictView,drawCommits,drawLibrary} from './note-sync-views.js';
import {uiText} from './ui-language.js';

const $=id=>document.getElementById(id);
const phaseText={disabled:'实验性同步已关闭',unbound:'未连接远端',idle:'就绪',pendingApply:'已收到远端更新，等待应用',conflict:'需要解决冲突',error:'同步失败',queued:'后台任务已排队'};
export function createNoteSync({api,current,sessions,prepare,safe,reload,navigate,openPdf,pick,fail,notify}) {
  const binding=$('sync-binding'),history=$('sync-history'),library=$('sync-library'),notices=$('sync-incoming');
  let prefs=null,bindingSession=null,historySession=null,libraryRequest=0,preferencesWrite=Promise.resolve();
  const pending=new Set(),acknowledging=new Set(),registered=new WeakSet();
  const post=(path,data={})=>api(path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)});
  const route=(s,method)=>'/api/documents/'+s.doc.id+'/sync/'+method;
  const isLive=s=>s?.doc&&sessions.get(s.doc.id)===s;
  const view=conflictView($('sync-conflicts'),{navigate,fail,decide:async(s,signature,decision)=>{
    await post(route(s,'decision'),{signature,...decision});await refresh(s,false);
  },finish:s=>apply(s,true)});
  function auto(s){return !!(prefs?.experimental&&prefs.autoSync&&s.syncBinding?.enabled&&s.syncBinding.configured);}
  function showSettings(){
    $('sync-enable').checked=!!prefs.experimental;$('sync-preferences').disabled=!prefs.experimental;
    $('sync-url').value=prefs.url||'';$('sync-device').value=prefs.deviceName||'';
    $('sync-auto').checked=!!prefs.autoSync;$('sync-token').value='';
    $('sync-token').placeholder=prefs.hasToken?'已保存，留空沿用':'粘贴服务端生成的令牌';
  }
  function setStatus(s,data){
    s.syncState=data;s.syncBinding=data.binding||s.syncBinding;s.syncLocked=!!data.conflict;
    if(data.phase!=='pendingApply')s.syncOpening=false;
    if(isLive(s))draw();
  }
  function draw(){
    const s=current(),enabled=!!prefs?.experimental;
    $('sync-library-open').hidden=!enabled;
    $('sync-toolbar').hidden=!(enabled&&s.doc&&s.syncBinding?.enabled&&s.syncBinding.configured);
    $('sync-cloud').toggleAttribute('hidden',!s.syncBinding?.verified);
    view.show(s,s.syncState?.conflict);
    document.body.classList.toggle('sync-readonly',!!(s.syncLocked||s.syncApplying||s.syncOpening));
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
      const status=history.querySelector('[data-status]'), error=d.error||jobs.find(j=>j.error)?.error;
      status.textContent=phaseText[d.phase]||'';
      if(error)status.append(status.textContent?' · ':'',error);
      const commits=d.history||[],revision=JSON.stringify(commits);
      if(history.dataset.revision!==revision){history.dataset.revision=revision;drawCommits(history.querySelector('[data-history]'),commits);}
      for(const b of history.querySelectorAll('[data-action]'))b.disabled=!enabled||!!d.conflict||!!historySession.syncApplying;
    }
  }
  document.addEventListener('pdf-noter-language',()=>{
    delete notices.dataset.key;
    draw();
  });
  async function apply(s,finish=false){
    if(s.syncApplying||!isLive(s)||!finish&&!safe(s))return;
    s.syncApplying=true;draw();
    try{
      if(!finish)await prepare(s);
      if(!isLive(s))return;
      const data=await post(route(s,finish?'finish':'action'),finish?{revision:s.doc.revision}:{action:'apply',revision:s.doc.revision});
      if(data.applied){s.syncReload=true;await reload(s);s.syncReload=false;}
      await refresh(s,false);
    }finally{s.syncApplying=false;s.syncOpening=false;draw();}
  }
  async function refresh(s,allowApply=true){
    if(!s?.doc)return;
    const d=await api(route(s,'status'));
    if(!isLive(s))return;
    setStatus(s,d);
    if(s.syncReload&&!s.syncApplying){s.syncApplying=true;try{await reload(s);s.syncReload=false;}finally{s.syncApplying=false;draw();}}
    if(allowApply&&prefs?.experimental&&d.phase==='pendingApply'&&!s.syncReload)await apply(s);
  }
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
    if(auto(s)&&!s.syncLocked){await post(route(s,'action'),{action:'open'});if(isLive(s))poll(s);}
  }
  function changed(){
    draw();
    for(const s of sessions.values())if(!registered.has(s))started(s).catch(fail);
  }
  async function saveSettings(data){
    prefs=await post('/api/sync/settings',data);
    showSettings();
    if(!prefs.experimental){if(history.open)history.close();if(library.open)library.close();libraryRequest++;}
    for(const s of sessions.values())await refresh(s,false);
    draw();$('sync-settings-message').textContent='已保存';
  }
  const update=data=>{preferencesWrite=preferencesWrite.catch(()=>{}).then(()=>saveSettings(data));preferencesWrite.catch(error=>{if(prefs)showSettings();fail(error);});};
  $('sync-enable').onchange=e=>update({experimental:e.target.checked});
  $('sync-settings-save').onclick=()=>{const data={url:$('sync-url').value.trim(),deviceName:$('sync-device').value.trim(),autoSync:$('sync-auto').checked};if($('sync-token').value)data.token=$('sync-token').value;update(data);};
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
    const s=current();if(!s.doc)return;
    historySession=s;history.dataset.revision='';history.querySelector('[data-path]').textContent=s.syncBinding?.path||'';
    history.showModal();try{await refresh(s);}catch(error){fail(error);}
  };
  for(const btn of history.querySelectorAll('[data-action]'))btn.onclick=async()=>{
    const s=historySession;if(!isLive(s)||!prefs?.experimental||s.syncLocked||s.syncApplying)return;
    try{
      if(btn.dataset.action==='push'){if(!safe(s))throw new Error('请先完成当前编辑操作，再推送。');await prepare(s);}
      await post(route(s,'action'),{action:btn.dataset.action,revision:s.doc.revision});await refresh(s);
    }catch(error){fail(error);}
  };
  $('sync-library-open').onclick=async()=>{
    library.showModal();const token=++libraryRequest,status=library.querySelector('[data-status]'),tree=library.querySelector('[data-tree]');
    tree.replaceChildren();status.textContent='正在读取远端目录…';
    try{
      const data=await post('/api/sync/tree');if(token!==libraryRequest||!library.open)return;
      status.textContent=data.notes.length?'':'远端还没有笔记。';
      drawLibrary(tree,data.notes,note=>download(note).catch(fail));
    }catch(error){if(library.open)status.textContent=error.message;}
  };
  async function download(note){
    const known=await post('/api/sync/locate',{path:note.path,sha256:note.sha256});
    const destination=known.pdfPath||(await pick('save-copy',(note.path.split('/').pop()||'笔记').replace(/\.pdf$/i,'')+'.pdf'))?.path;
    if(!destination)return;
    const {jobId}=await post('/api/sync/download',{path:note.path,destination});
    library.querySelector('[data-status]').textContent='正在下载 '+note.path;
    for(;;){
      const job=await api('/api/sync/jobs/'+encodeURIComponent(jobId));
      if(job.state==='done'){
        library.close();await openPdf(job.pdfPath||destination);
        const s=current();
        if(s.doc?.sourcePath===job.pdfPath||s.doc?.id===known.documentId){
          await post(route(s,'adopt'),{jobId});
          await attach(s);draw();
          if(!s.syncLocked)await post(route(s,'action'),{action:'pull'});
        }
        return;
      }
      if(['failed','paused','retry'].includes(job.state)){notify(job.error||'下载已保留在后台队列。');return;}
      await new Promise(resolve=>setTimeout(resolve,750));
    }
  }
  setInterval(()=>{for(const s of sessions.values())if(s.syncReload||s.syncLocked||prefs?.experimental&&s.syncBinding?.configured&&s.syncBinding.enabled)poll(s);},1700);
  return {auto,changed,attach,mounted,editBinding,get enabled(){return !!prefs?.experimental;},
    async init(){prefs=await api('/api/sync/settings');showSettings();changed();},
    async close(s){if(auto(s)&&!s.syncLocked)await post(route(s,'action'),{action:'close',revision:s.doc.revision});}
  };
}
