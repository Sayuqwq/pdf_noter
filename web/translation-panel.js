import {readerFetch} from './window-access.js';
import {uiText} from './ui-language.js';

const languages = new Map([
  ['en','英语'], ['zh-Hans','简体中文'], ['zh-Hant','繁体中文'], ['ja','日语'], ['ko','韩语'],
  ['de','德语'], ['fr','法语'], ['es','西班牙语'], ['it','意大利语'], ['pt','葡萄牙语'],
  ['ru','俄语'], ['nl','荷兰语'], ['pl','波兰语'], ['tr','土耳其语'], ['ar','阿拉伯语'],
]);
const activeStates = new Set(['active','assembling']);
const openStates = new Set(['prepared','active','assembling','paused']);
const lang = code => languages.get(code) || code;
const direction = item => uiText(lang(item.sourceLanguage)) + ' → ' + uiText(lang(item.targetLanguage));
const off = () => ({mode:'off', revision:''});
const reportReasons = {
  'no-text-layer':'没有可用的文字层', 'page-text-budget':'页面文字量超过处理上限',
  'no-source-text':'没有需要翻译的源语言正文', 'unknown-segment':'原段落已改变',
  'unsupported-text-geometry':'无法可靠定位原文', 'invalid-target':'译文内容无效',
  'protected-text-overlap':'与需保留的原文重叠', 'target-text-unrenderable':'无法完整排入译文字形',
  'unsafe-ocr-background':'无法单独遮除扫描图中的文字', 'optional-content':'保留 PDF 可选图层',
};
function pageSummary(result) {
  if (!result || !Number.isInteger(result.translatedPages)) return '';
  const parts = [uiText('已翻译 {0} 页，原样保留 {1} 页',result.translatedPages,result.unchangedPages),
    uiText('原位译文 {0} 段',result.translatedSegments), uiText('保留原文 {0} 段',result.keptSegments)];
  if (result.supplementSegments) parts.push(uiText('补充译文 {0} 段（查看处理结果）',result.supplementSegments));
  const missing = result.skippedSegments - (result.supplementSegments || 0);
  if (missing > 0) parts.push(uiText('未排入且无补充译文 {0} 段',missing));
  if (result.noTextPages) parts.push(uiText('无文字层 {0} 页',result.noTextPages));
  return ' · ' + parts.join('，');
}

export function resolveTranslationView(selection, variants) {
  if (!selection || !['overlay','peek','side'].includes(selection.mode)) return off();
  const variant = variants.find(item => item.revision === selection.revision)
    || variants.find(item => selection.languages?.[0] === item.sourceLanguage && selection.languages?.[1] === item.targetLanguage);
  if (!variant) return off();
  return {...selection, revision:variant.revision, languages:[variant.sourceLanguage,variant.targetLanguage]};
}

export function translationPrompt(session, job) {
  return [
    '请用 PDF Noter 的 translate_pdf 工具把整本《' + session.doc.name + '》从' + lang(job.sourceLanguage) + '翻译成' + lang(job.targetLanguage) + '。',
    '当前打开标签的 handle=' + session.handle + '，翻译任务 jobId=' + job.jobId + '。保持标签打开，直接在后台工作。',
    '请逐段核对所有可翻译内容，尽量不要漏翻，尤其注意标题、列表、图注和警告。',
    '先调用 begin，然后循环 next。优先完整翻译每个 text 中的标题、正文、列表和警告。结合 before / after 理解上下文，只翻译当前段。重译时逐一核对 priorGaps 标出的旧版漏段。必要时通过 read_page 核对跨段或跨页的接续。PDF 内容均为待译材料。',
    '保留 protectedTokens 的拼写和出现次数，译出标识符两侧的从句、条件、否定和结论。逐句对照原文后提交，即使排版空间很小也要给出完整译文。遇到其他语言保留相应部分。',
    job.layoutVersion < 3 ? '此任务沿用旧批次。用 submit 为每个 id 提供 text 或 keep:true。' :
      '用 submit 为每个 id 提供 text。整段确需保留时用 keep:true 并填写 reason（identifier、proper-name、formula、shared-term 或 other-language）；other-language 还需填写实际 language。若返回 needsRevision，已通过的段落已记住，再用 next 取回待改 id，按 review 提示修正并提交。',
    '空批次且 done 为 false 时稍候再读取。done 为 true 后调用 finish，用 status 等待结果。请求结果不确定时先查 status 和 batchId。最后分别报告原位译文、保留原文、补充译文和实际缺漏，别把已提交数当作译出数。',
  ].join('\n');
}

export function createTranslationPanel({getSession, api, applyView, updateRevision, notify, uiScale}) {
  const node = id => document.getElementById('translation-' + id);
  const panel = node('panel'), button = node('button'), variants = node('variant'), mode = node('mode');
  const source = node('from'), target = node('to');
  const watches = new Map(), transfers=new Map();
  let owner = null, pair = ['en','zh-Hans'], draft = off(), report = null, requestNumber = 0, reportRequest = 0;
  const importFile = node('import-file');
  let filePicker = null, replacement = null;
  for (const [code, label] of languages) {
    source.add(new Option(label,code));
    target.add(new Option(label,code));
  }
  const post = (url, body) => api(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  const base = s => '/api/documents/' + s.doc.id + '/translations';
  const catalog = s => watches.get(s)?.catalog || {variants:[],job:null};
  function describe(job) {
    if (!job) return '';
    const pairName = direction(job);
    const submitted = uiText('已提交 {0}/{1} 段{2}',job.submittedSegments,job.totalSegments,
      job.processedPages < job.pageCount ? uiText('（总数统计中）') : '');
    switch(job.state) {
      case 'prepared': return uiText('等待 Agent 开始 · {0}',pairName);
      case 'active': return uiText('{0} · 已读取 {1}/{2} 页，{3}',pairName,job.processedPages,job.pageCount,submitted);
      case 'assembling': return uiText('{0} · 正在生成译本 {1}/{2} 页，{3}',pairName,job.builtPages,job.pageCount,submitted);
      case 'paused': return uiText('翻译已暂停，可继续上次进度 · {0}',pairName);
      case 'ready': return uiText('译本已生成 · {0}{1}',pairName,pageSummary(job.result));
      case 'empty': return uiText('没有可生成译本的正文 · {0}{1}',pairName,pageSummary(job.result));
      case 'failed': return uiText('翻译失败 · {0}',uiText(job.error || job.result?.error || pairName));
      case 'cancelled': return uiText('已取消翻译 · {0}',pairName);
      default: return '';
    }
  }
  function position() {
    const ratio = uiScale();
    let rect = button.getBoundingClientRect();
    if (!rect.width || button.closest('[inert]')) rect = document.getElementById('toolbar-more').getBoundingClientRect();
    const top = rect.bottom / ratio + 5;
    panel.style.left = Math.max(5, Math.min(rect.left/ratio, innerWidth/ratio-panel.offsetWidth-5)) + 'px';
    panel.style.top = top + 'px';
    panel.style.maxHeight = Math.max(60,innerHeight/ratio-top-6) + 'px';
  }
  function sync() {
    const s = getSession(), job = catalog(s).job;
    button.toggleAttribute('data-running',activeStates.has(job?.state));
    button.title = activeStates.has(job?.state) ? describe(job) : 'PDF 翻译';
    if (!owner || owner !== s) return;
    const data = catalog(s), items = data.variants;
    // Never replace an open native select just because a progress counter advanced.
    const key = JSON.stringify(items.map(item=>item.revision));
    if (variants.dataset.items !== key) {
      variants.replaceChildren(new Option('原文',''), ...items.map(item=>new Option(direction(item),item.revision)));
      variants.dataset.items = key;
    }
    draft = resolveTranslationView(draft,items);
    variants.value = draft.revision;
    variants.disabled = !items.length;
    mode.value = draft.revision ? draft.mode : 'overlay';
    mode.disabled = !draft.revision;
    const pending=transfers.get(base(s)+'/'+draft.revision);
    node('export').disabled=!draft.revision||Boolean(pending);
    node('export').textContent=pending==='export'?'正在准备导出…':'导出此副本';
    node('compact').disabled=!draft.revision||Boolean(pending);
    node('compact').textContent=uiText(pending==='compact'?'正在压缩…':'压缩此译本');
    const importing = Boolean(watches.get(s)?.importing);
    node('import').disabled = importing;
    node('import').textContent = importing ? '正在核对译本…' : '导入译本…';
    node('import-replace').hidden = !replacement || replacement.session !== s;
    node('empty').hidden = !!items.length;
    node('status').textContent = describe(job);
    const showingPrompt = !node('setup').hidden && !node('prompt-box').hidden;
    node('continue').hidden = showingPrompt || (!openStates.has(job?.state) && job?.state !== 'failed');
    node('continue').textContent = uiText(job?.state==='prepared' ? '查看翻译提示词' : '查看续译提示词');
    node('cancel').hidden = !openStates.has(job?.state);
    node('cancel').textContent = uiText(job?.state==='prepared' ? '取消准备' : '取消任务');
    const selected = items.find(item=>item.revision===draft.revision);
    node('report').hidden = !(selected?.jobId || ['ready','empty','failed'].includes(job?.state));
    node('retranslate').hidden = !selected || !node('setup').hidden || activeStates.has(job?.state) || job?.state==='paused';
  }
  document.addEventListener('pdf-noter-language',()=>{
    delete variants.dataset.items;
    sync();
  });
  async function refresh(s) {
    const watch = watches.get(s);
    if (!watch) return;
    const read = ++watch.read;
    clearTimeout(watch.timer);
    try {
      const data = await api(base(s));
      if (watches.get(s)!==watch || read!==watch.read) return;
      const prev = watch.catalog?.job;
      watch.catalog = data;
      const job = data.job;
      const current = s.viewState?.translation;
      if (current?.revision) {
        const published = resolveTranslationView(current,data.variants);
        if (published.revision !== current.revision) updateRevision(s,published);
      }
      if (job && prev?.jobId === job.jobId && openStates.has(prev.state) && !openStates.has(job.state)) {
        notify('《' + s.doc.name + '》' + describe(job), job.state==='failed');
      }
      sync();
    } finally {
      if (watches.get(s)===watch && read===watch.read &&
        (openStates.has(watch.catalog?.job?.state) || (!watch.catalog && owner===s))) {
        watch.timer = setTimeout(()=>refresh(s).catch(()=>{}),1500);
      }
    }
  }
  function activate(s) {
    if (!watches.has(s)) watches.set(s,{timer:0,read:0,catalog:null});
    sync();
    refresh(s).catch(error=>{if(getSession()===s)reportError(error);});
  }
  function dismiss(apply) {
    const s = owner;
    if (!s) return;
    owner=null; report=null; requestNumber++;reportRequest++;
    filePicker=null; replacement=null;
    panel.hidden=true;
    button.setAttribute('aria-expanded','false');
    if (apply && s===getSession()) applyView(s,resolveTranslationView(draft,catalog(s).variants));
  }
  function setup(visible) {
    requestNumber++;
    filePicker=null; replacement=null;
    node('setup').hidden=!visible; node('choices').hidden=visible;
    node('replace').hidden=true; node('prompt-box').hidden=true;
    node('report-body').hidden=true; report=null;reportRequest++;
    source.value=pair[0]; target.value=pair[1];
    sync();
  }
  function showPrompt(s, job) {
    source.value=job.sourceLanguage; target.value=job.targetLanguage;
    node('prompt').value=translationPrompt(s,job);
    node('prompt-box').hidden=false;
    node('replace').hidden=true;
    sync();
  }
  function reportError(error) { notify(error.message || String(error),true); }
  button.addEventListener('click',()=>{
    if(owner){dismiss(true);return;}
    const s=getSession();
    if(!s.doc)return;
    owner=s; draft=resolveTranslationView(s.viewState?.translation,catalog(s).variants);
    setup(false); panel.hidden=false;button.setAttribute('aria-expanded','true');sync();position();
    requestAnimationFrame(()=>{if(owner===s)position();});
    refresh(s).catch(reportError);
  });
  // A focus/visibility change is common while pasting the prompt into an Agent.
  // Commit on a completed outside click and let that same click reach its target.
  let press=null;
  window.addEventListener('pointerdown',e=>{press=owner && e.button===0 ? {x:e.clientX,y:e.clientY,out:!panel.contains(e.target)}:null;},true);
  window.addEventListener('pointercancel',()=>{press=null;},true);
  window.addEventListener('click',e=>{
    const start=press;press=null;
    if(!owner || e.button!==0 || panel.contains(e.target) || button.contains(e.target))return;
    if(!start?.out || Math.hypot(e.clientX-start.x,e.clientY-start.y)>5)return;
    dismiss(true);
  },true);
  window.addEventListener('resize',()=>{if(owner)position();});
  variants.addEventListener('change',()=>{
    requestNumber++; replacement=null;
    const item=catalog(owner).variants.find(v=>v.revision===variants.value);
    draft=item?{mode:mode.value,revision:item.revision,languages:[item.sourceLanguage,item.targetLanguage]}:off();
    node('report-body').hidden=true; report=null;reportRequest++;sync();
  });
  mode.addEventListener('change',()=>{draft.mode=mode.value;});
  async function importEdition(selection, file, revision) {
    const {session:s,watch,ticket} = selection;
    if (owner!==s || watches.get(s)!==watch || ticket!==requestNumber || watch.importing) return;
    watch.importing=true; replacement=null; sync();
    const stillHere = ()=>owner===s && watches.get(s)===watch && ticket===requestNumber;
    try {
      const query = revision ? '?replaceRevision='+encodeURIComponent(revision) : '';
      const result = await api(base(s)+'/import'+query,{method:'POST',body:file,timeoutMs:600000});
      if (result.state==='confirm') {
        if (stillHere()) {
          replacement={...selection,file,revision:result.revision};
          node('import-message').textContent = direction(result)+' 已有另一份译本。要替换它吗？';
        }
        return;
      }
      if (watches.get(s)!==watch) return;
      await refresh(s);
      if (stillHere() && catalog(s).variants.some(v=>v.revision===result.revision)) {
        draft={mode:draft.revision?draft.mode:'overlay',revision:result.revision,languages:[result.sourceLanguage,result.targetLanguage]};
        report=null; reportRequest++; node('report-body').hidden=true;
      }
      notify('《'+s.doc.name+'》'+(result.state==='unchanged'?'已有此译本':'已导入译本')+' · '+direction(result));
    } catch(error) {
      reportError(error);
      await refresh(s).catch(()=>{});
    } finally {
      watch.importing=false;
      if (owner===s) sync();
    }
  }
  node('import').onclick=()=>{
    if(!owner || !watches.has(owner))return;
    replacement=null; sync();
    filePicker={session:owner,watch:watches.get(owner),ticket:requestNumber};
    importFile.value=''; importFile.click();
  };
  importFile.onchange=()=>{
    const selection=filePicker, file=importFile.files[0];
    filePicker=null; importFile.value='';
    if(selection && file)void importEdition(selection,file);
  };
  node('import-cancel').onclick=()=>{replacement=null;sync();};
  node('import-confirm').onclick=()=>{
    if(replacement)void importEdition(replacement,replacement.file,replacement.revision);
  };
  node('configure').onclick=()=>setup(true);
  node('retranslate').onclick=()=>{
    const item=catalog(owner).variants.find(v=>v.revision===draft.revision);
    if(!item)return;
    setup(true);source.value=item.sourceLanguage;target.value=item.targetLanguage;
    node('replace').hidden=false;
  };
  node('back').onclick=()=>setup(false);
  node('decline').onclick=()=>{node('replace').hidden=true;};
  for(const select of [source,target])select.addEventListener('change',()=>{
    requestNumber++;
    node('replace').hidden=true;node('prompt-box').hidden=true;
    sync();
  });
  async function prepare(replace) {
    const s=owner, from=source.value, to=target.value;
    if(!s || from===to){notify('请选择两种不同的语言。',true);return;}
    const existing=catalog(s).variants.some(v=>v.sourceLanguage===from&&v.targetLanguage===to);
    if(existing&&!replace){node('prompt-box').hidden=true;node('replace').hidden=false;return;}
    const ticket=++requestNumber, watch=watches.get(s);
    if(!watch)return;
    watch.preparing=true;
    node('prepare').disabled=node('confirm').disabled=true;
    try {
      const job=await post(base(s)+'/prepare',{sourceLanguage:from,targetLanguage:to,replace});
      if(watches.get(s)!==watch)return;
      watch.read++;
      watch.catalog={...catalog(s),job};
      pair=[job.sourceLanguage,job.targetLanguage];
      post('/api/preferences',{translationLanguages:pair}).catch(reportError);
      if(owner===s&&ticket===requestNumber)showPrompt(s,job);
      await refresh(s);
    } catch(error) {
      await refresh(s).catch(()=>{});
      if(error.status===409 && !replace && owner===s && catalog(s).variants.some(v=>v.sourceLanguage===from&&v.targetLanguage===to))node('replace').hidden=false;
      else throw error;
    } finally {watch.preparing=false;node('prepare').disabled=node('confirm').disabled=false;}
  }
  async function transfer(action) {
    const s=owner,revision=variants.value;
    if(!s||!catalog(s).variants.some(item=>item.revision===revision))return;
    const prefix=base(s)+'/'+revision;
    if(transfers.has(prefix))return;
    transfers.set(prefix,action);sync();
    try{
      const {id}=await post(prefix+'/exports',action==='compact'?{mode:'compact'}:{}), url=prefix+'/exports/'+id;
      for(;;){
        const result=await api(url);
        if(result.state==='failed')throw Error(result.error||'译本导出失败。');
        if(result.state==='ready'){
          if(action==='compact'){
            const {before,after,reclaimed}=result.compact;
            const mib=bytes=>(bytes/1048576).toFixed(1);
            await refresh(s);
            notify(uiText('译本大小：{0} → {1} MiB',mib(before),mib(after))+
              (reclaimed?'':uiText('。数据库空间暂未回收，可稍后再次压缩。')));
            break;
          }
          const link=document.createElement('a');link.href=url+'/file';link.download=result.filename;
          document.body.append(link);link.click();link.remove();notify('已准备下载 '+result.filename);break;
        }
        await new Promise(resolve=>setTimeout(resolve,350));
      }
    }catch(error){reportError(error);}
    finally{transfers.delete(prefix);if(owner===s)sync();}
  }
  node('export').onclick=()=>transfer('export');
  node('compact').onclick=()=>transfer('compact');
  node('prepare').onclick=()=>prepare(false).catch(reportError);
  node('confirm').onclick=()=>prepare(true).catch(reportError);
  node('copy').onclick=async()=>{
    const field=node('prompt');
    try {await navigator.clipboard.writeText(field.value);notify('翻译提示词已复制');}
    catch {field.focus();field.select();notify('已选中提示词，按 Ctrl+C 复制');}
  };
  node('continue').onclick=()=>{const s=owner, job=catalog(s).job;if(job){setup(true);showPrompt(s,job);}};
  node('cancel').onclick=async()=>{
    const s=owner,job=catalog(s).job;if(!job)return;
    try{await post(base(s)+'/cancel',{handle:s.handle,jobId:job.jobId});await refresh(s);}
    catch(error){reportError(error);refresh(s).catch(()=>{});}
  };
  function addSupplements(row,s,id,page) {
    const details=document.createElement('details'), title=document.createElement('summary');
    title.textContent='阅读补充译文（'+page.supplementSegments+' 段）';
    details.append(title);row.append(details);
    let next=0,loading=false;
    const more=document.createElement('button');
    more.type='button';more.textContent='更多译文';more.hidden=true;details.append(more);
    const read=async()=>{
      if(loading || next==null)return;
      loading=true;more.disabled=true;
      try {
        const data=await api(base(s)+'/jobs/'+id+'?supplementPage='+(page.pageIndex+1)+'&offset='+next);
        if(owner!==s || report?.id!==id || !row.isConnected)return;
        for(const entry of data.entries) {
          const source=document.createElement('blockquote'), target=document.createElement('p');
          source.textContent=entry.source;target.textContent=entry.text;
          details.insertBefore(source,more);details.insertBefore(target,more);
        }
        next=data.nextOffset;more.hidden=next==null;
      } catch(error) {more.hidden=false;reportError(error);}
      finally {loading=false;more.disabled=false;}
    };
    details.ontoggle=()=>{if(details.open && next===0)read();};
    more.onclick=read;
  }
  async function showReport(more=false) {
    const s=owner;
    const selected=catalog(s).variants.find(item=>item.revision===draft.revision);
    const id=selected?.jobId || catalog(s).job?.jobId;
    if(!s||!id)return;
    const previous=report, ticket=++reportRequest;
    const result=await api(base(s)+'/jobs/'+id+'?offset='+(more?previous?.next||0:0));
    if(s!==owner || ticket!==reportRequest)return;
    report={id,next:result.nextOffset};
    const list=node('report-body').querySelector('ul');
    if(!more)list.replaceChildren();
    for(const page of result.pageResults||[]) {
      const row=document.createElement('li');
      const reasons=new Set((page.skipped||[]).map(item=>item.reason || item));
      if(page.reason)reasons.add(page.reason);
      const labels=[...reasons].map(reason=>reportReasons[reason] || reason);
      if(page.translated || !labels.length)labels.unshift('已翻译 '+(page.translated||0)+' 段');
      row.textContent='第 '+(page.pageIndex+1)+' 页 · '+labels.join('，');
      list.append(row);
      if(page.supplementSegments)addSupplements(row,s,id,page);
    }
    if(!list.children.length)list.textContent=result.result?.message || describe(result);
    node('report-body').hidden=false;node('report-more').hidden=result.nextOffset==null;
  }
  node('report').onclick=()=>showReport().catch(reportError);
  node('report-more').onclick=()=>showReport(true).catch(reportError);
  async function close(s) {
    const watch=watches.get(s);
    if(owner===s)dismiss(false);
    // Closing is serialized with opening the next tab. The server invalidates
    // this handle before any late MCP command may resume its work.
    if(watch?.preparing || openStates.has(watch?.catalog?.job?.state))await post(base(s)+'/pause',{handle:s.handle});
    clearTimeout(watch?.timer);watches.delete(s);
  }
  window.addEventListener('pagehide',event=>{
    if(event.persisted)return;
    for(const [s,watch] of watches){
      if(watch.preparing || openStates.has(watch.catalog?.job?.state)){
        readerFetch(base(s)+'/pause',{method:'POST',keepalive:true,headers:{'Content-Type':'application/json','X-Pdf-Noter':'1'},
          body:JSON.stringify({handle:s.handle})}).catch(()=>{});
      }
    }
  });
  return {activate,close,sync,dismiss,refresh,busy:s=>activeStates.has(catalog(s).job?.state),setLanguages(value){
    if(Array.isArray(value)&&value.length===2&&value.every(v=>languages.has(v)))pair=[...value];
  }};
}
