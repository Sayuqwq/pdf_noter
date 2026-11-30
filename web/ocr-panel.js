import {readerFetch} from './window-access.js';
const running = new Set(['queued','running','ready','publishing','locked','switched']);
const labels = {queued:'等待识别',running:'正在识别',recognize:'正在识别',compose:'生成文字层',verify:'核对页面',ready:'等待切换版本',
  publishing:'正在换版',locked:'等待解除占用',switched:'正在载入 OCR 版',awaitingOpen:'OCR 版已生成',paused:'已暂停',done:'OCR 完成',empty:'没有需要补充的文字',failed:'OCR 未完成',discarded:'已放弃'};

export function createOcrPanel({current,api,pick,notify,choose,canSwitch,reload}){
  const node=key=>document.getElementById('ocr-'+key);
  const dialog=node('dialog'),locked=node('lock-dialog'),watchers=new Map();
  let owner=null,installing=false;
  const base=s=>'/api/documents/'+s.doc.id+'/ocr';
  const action=(s,name,body={})=>api(base(s)+'/'+name,{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify(body),timeoutMs:125000});
  const isBusy=s=>running.has(watchers.get(s)?.data?.job?.state);
  function describe(job){
    if(!job)return '';
    const text=labels[job.stage]||labels[job.state]||'';
    return text+(running.has(job.state)?' · '+job.percent+'%':'')+(job.error?' · '+job.error:'');
  }
  function sync(){
    const active=current(),w=watchers.get(active),j=w?.data?.job;
    const background=[...watchers].find(([s])=>isBusy(s));
    const shown=isBusy(active)?[active,w]:background,badge=node('badge');
    badge.hidden=!shown;
    badge.textContent=shown?shown[1].data.job.percent+'%':'';
    const menu=document.getElementById('app-menu-button');
    menu.title=shown?'《'+shown[0].doc.name+'》'+describe(shown[1].data.job):'应用菜单';
    node('button').toggleAttribute('data-running',!!shown);
    node('menu-progress').textContent=shown?describe(shown[1].data.job):'';
    locked.hidden=!(j?.state==='locked' && w.data.owns);
    if(!locked.hidden)node('lock-message').textContent='请关闭其他程序中占用《'+active.doc.name+'》的文件。解除占用后会自动换版，此时可以切换到其他标签。';
    if(!owner || !dialog.open)return;
    const data=watchers.get(owner)?.data,job=data?.job,info=data?.inspection;
    node('document').textContent=owner.doc.name;
    let summary='正在检查当前 PDF…';
    if(info?.state==='complete')summary='可选择文本 '+info.selectableLines.toLocaleString('zh-CN')+' 行，覆盖 '+info.selectablePages+'/'+info.pages+' 页。\n其中已确认 OCR '+info.ocrLines.toLocaleString('zh-CN')+' 行。'+(info.uncertainPages?'另有 '+info.uncertainPages+' 页的文字来源待确认。':'');
    if(info?.state==='checking')summary='正在检查 '+info.processed+' / '+info.pages+' 页…';
    if(info?.state==='failed')summary=info.error;
    node('assessment').textContent=summary;
    const busy=running.has(job?.state),resume=['paused','failed'].includes(job?.state);
    node('install').hidden=data?.installed!==false;
    node('install').disabled=installing;
    node('start').hidden=busy;
    node('start').textContent=resume?'继续上次识别':'开始识别';
    node('start').disabled=!data?.installed||(!resume&&(info?.state!=='complete'||!info.candidates));
    node('pause').hidden=!busy||!data?.owns||['publishing','switched'].includes(job?.state);
    node('mode').disabled=node('profile').disabled=busy||resume;
    if((busy||resume)&&job){node('mode').value=job.mode;node('profile').value=job.profile;}
    node('discard').hidden=!resume;
    node('progress').hidden=!busy;
    node('progress').value=job?.percent||0;
    const totals=job?.report?' · '+job.report.pages+' 页、'+job.report.lines+' 行':'';
    node('status').textContent=installing?'正在校验并安装组件…':describe(job)+totals+(job?.backup?' · 原件 '+job.backup:'');
    const report=node('report'),warnings=job?.report?.warnings||[];
    const blanks=job?.report?.noTextPages||[];
    report.hidden=!warnings.length&&!blanks.length;
    if(report.dataset.job!==(job?.id||'') || Number(report.dataset.count)!==warnings.length || Number(report.dataset.blanks)!==blanks.length){
      report.dataset.job=job?.id||'';report.dataset.count=String(warnings.length);report.dataset.blanks=String(blanks.length);
      report.querySelector('ul').replaceChildren(...warnings.map(p=>{
        const li=document.createElement('li');li.textContent='第 '+p.page+' 页 · '+p.reasons.join('，');return li;
      }));
      if(blanks.length){const li=document.createElement('li');li.textContent='未检出文字的页码：'+blanks.join('、');report.querySelector('ul').append(li);}
    }
  }
  function dismiss(){if(dialog.open)dialog.close();owner=null;}
  function schedule(s,w,delay){
    clearTimeout(w.timer);
    if(watchers.get(s)===w)w.timer=setTimeout(()=>refresh(s).catch(error=>{if(watchers.get(s)===w && owner===s)notify(error.message,true);}),delay);
  }
  async function refresh(s,allowSwitch=true){
    const w=watchers.get(s);
    if(!w)return;
    const ticket=++w.ticket;
    clearTimeout(w.timer);
    try{
      const handle=w.switchHandle||s.handle;
      const data=await api(base(s)+'?handle='+encodeURIComponent(handle));
      if(watchers.get(s)!==w||ticket!==w.ticket)return;
      const previous=w.data?.job;
      w.data=data;sync();
      const job=data.job;
      if(w.applied===job?.id && job?.state==='done'){w.switchHandle=null;s.ocrHandoff=false;}
      if(allowSwitch && job?.state==='awaitingOpen'){
        w.data=await action(s,'ack',{id:job.id,handle:s.handle});sync();return;
      }
      if(previous && previous.id===job?.id && previous.state!==job.state && ['done','empty','failed'].includes(job.state)){
        notify('《'+s.doc.name+'》'+describe(job),job.state==='failed');
      }
      if(allowSwitch && data.owns && ['ready','locked','switched'].includes(job?.state) && !w.applying && canSwitch(s)){
        w.applying=true;s.ocrHandoff=true;
        w.switchHandle=handle;
        try{
          const command={handle,id:job.id};
          const next=job.state==='switched'?data:await action(s,'publish',command);
          if(watchers.get(s)!==w)return;
          w.data={...next,owns:true};sync();
          if(next.job.state==='switched'){
            if(w.applied!==job.id){
              if(!await reload(s))return;
              w.applied=job.id;
            }
            const finish=await action(s,'ack',command);
            w.data=finish;
            notify('《'+s.doc.name+'》OCR 完成，已启用可搜索版本。');
            if(owner===s)await action(s,'inspect');
          }else if(next.job.state==='failed')notify(next.job.error,true);
        }finally{w.applying=false;if(!['switched','publishing'].includes(w.data?.job?.state)){w.switchHandle=null;s.ocrHandoff=false;}sync();}
      }
    }finally{
      if(watchers.get(s)===w && ticket===w.ticket &&
        (isBusy(s)||owner===s||w.data?.inspection?.state==='checking'))schedule(s,w,w.data?.job?.state==='locked'?2000:850);
    }
  }
  function activate(s){
    if(!watchers.has(s))watchers.set(s,{ticket:0,timer:0,data:null});
    refresh(s).catch(()=>{});sync();
  }
  node('button').onclick=async()=>{
    const s=current();if(!s.doc)return;
    owner=s;dialog.showModal();sync();
    try{await action(s,'inspect');await refresh(s);}catch(e){notify(e.message,true);}
  };
  node('close').onclick=dismiss;
  dialog.addEventListener('close',()=>{owner=null;});
  node('start').onclick=async()=>{
    const s=owner;if(!s)return;
    node('start').disabled=true;
    try{
      const resume=['paused','failed'].includes(watchers.get(s)?.data?.job?.state);
      await action(s,resume?'resume':'start',{handle:s.handle,mode:node('mode').value,profile:node('profile').value});
      if(owner===s)dismiss();
      await refresh(s);
    }catch(e){notify(e.message,true);sync();}
  };
  async function pause(s){
    const w=watchers.get(s);
    if(w?.data?.owns && isBusy(s)){
      w.data=await action(s,'pause',{handle:w.switchHandle||s.handle,id:w.data.job.id});
      sync();
    }
  }
  node('pause').onclick=()=>pause(owner).catch(e=>notify(e.message,true));
  node('discard').onclick=async()=>{
    const s=owner,job=watchers.get(s)?.data?.job;
    if(!job)return;
    if(await choose('放弃此次 OCR？','继续任务可以复用已完成页面。',[['cancel','保留任务',true],['discard','放弃任务']])!=='discard')return;
    try{await action(s,'discard',{id:job.id});await refresh(s);}catch(e){notify(e.message,true);}
  };
  node('install').onclick=async()=>{
    const s=owner;if(!s||installing)return;
    try{
      const file=await pick('ocr-pack');if(file.cancelled)return;
      installing=true;sync();
      await api('/api/ocr/install',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({path:file.path}),timeoutMs:300000});
      await refresh(s);
    }catch(e){notify(e.message,true);}finally{installing=false;sync();}
  };
  node('retry').onclick=()=>refresh(current()).catch(e=>notify(e.message,true));
  function forget(s){const w=watchers.get(s);if(w)clearTimeout(w.timer);watchers.delete(s);if(owner===s)dismiss();sync();}
  window.addEventListener('pagehide',e=>{
    if(e.persisted)return;
    for(const [s,w] of watchers)if(w.data?.owns&&isBusy(s))
      readerFetch(base(s)+'/pause',{method:'POST',keepalive:true,headers:{'Content-Type':'application/json','X-Pdf-Noter':'1'},
        body:JSON.stringify({id:w.data.job.id,handle:w.switchHandle||s.handle})}).catch(()=>{});
  });
  return {activate,sync,refresh:s=>refresh(s,false),busy:s=>isBusy(s)&&watchers.get(s)?.data?.owns,pause,forget};
}
