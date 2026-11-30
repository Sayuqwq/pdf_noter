import {aiTypes,pageRange,versionsOf} from './ai-versions.js';
import {uiText,languageInfo} from './ui-language.js';

const element=(tag,text)=>{
  const node=document.createElement(tag);
  node.textContent=text;
  return node;
};
const pages=range=>range?(range[0]===range[1]?uiText('第 {0} 页',range[0]):uiText('第 {0}–{1} 页',...range)):uiText('范围未记录');

export function createAiVersionDialog(getSession) {
  const button=document.querySelector('#ai-version-info'),dialog=document.querySelector('#ai-version-dialog');
  const list=dialog.querySelector('.ai-version-list');
  list.translate=false;
  let last=null;
  function render(s) {
    const audit=versionsOf(s.aiHistory), versions=audit.versions,chain=new Set();
    for(let n=versions.length;n;n=versions[n-1].parent)chain.add(n);
    const eligible=new Set(s.aiHistory.batches.map(b=>b.id));
    const expanded=new Set([...list.querySelectorAll('details[open]')].map(n=>n.dataset.batch));
    const fragment=document.createDocumentFragment();
    for(let i=versions.length-1;i>=0;i--){
      const v=versions[i],n=i+1,row=document.createElement('section');
      const state=n===audit.current?'当前版本':!chain.has(n)?'已替代':!eligible.has(v.id)?'已归档':n>audit.current?'可前进':'已应用';
      const date=v.at ? new Date(v.at).toLocaleString(languageInfo().language,{hour12:false}) : uiText('日期未记录');
      row.append(element('h3',uiText('第 {0} 版 · {1}',n,uiText(state))),element('small',date+' · '+pages(v.pages)));
      const summary=element('p',v.summary || uiText('当时未记录概述'));
      summary.className='ai-version-summary';
      row.append(summary);
      if(v.counts){
        const total=Object.keys(aiTypes).reduce((sum,k)=>sum+(v.counts[k]||0),0);
        row.append(element('p',uiText('提交时共 {0} 条批注，其中 AI 批注 {1} 条',v.counts.total,total)),
          element('p',Object.entries(aiTypes).filter(([key])=>key in v.counts).map(([key,title])=>uiText(title)+' '+v.counts[key]).join(' · ')));
      }else row.append(element('p',uiText('旧版未记录提交时的数量')));
      if(v.ops)row.append(element('p',uiText('本批新增 {0} · 修改 {1} · 删除 {2}',v.ops.added,v.ops.updated,v.ops.deleted)));
      if(v.adopted.length){
        const details=document.createElement('details'),items=document.createElement('ul');
        details.dataset.batch=v.id;details.open=expanded.has(v.id);
        details.append(element('summary',uiText('已转为普通批注（{0}）',v.adopted.length)));
        for(const item of v.adopted)items.append(element('li',uiText('第 {0} 页 · {1} · {2}',item.page,uiText(aiTypes[item.type]),item.text||uiText('无正文'))));
        details.append(items);row.append(details);
      }else row.append(element('small',uiText(v.at?'已转为普通批注 0 条':'旧版未记录接管明细')));
      fragment.append(row);
    }
    const ids=new Set(versions.map(v=>v.id));
    for(const {id,scope} of s.viewState?.pastAiScopes||[]){
      if(!ids.has(id))fragment.append(element('p',uiText('旧批次执行范围 · {0}{1}',pages(pageRange(scope)),scope.label?' · '+scope.label:'')));
    }
    if(!fragment.childNodes.length)fragment.append(element('p',uiText('这份 PDF 还没有 AI 批注版本。')));
    list.replaceChildren(fragment);last=s.aiHistory;
  }
  button.addEventListener('click',()=>{
    const s=getSession();if(!s.doc)return;
    render(s);dialog.showModal();
  });
  document.addEventListener('pdf-noter-language',()=>{const top=list.scrollTop;last=null;refresh();list.scrollTop=top;});
  function refresh() {
    const s=getSession(),h=s.aiHistory;
    button.disabled=!s.doc;
    const counter=(h.audit?.current??h.cursor)+'/'+(h.audit?.versions.length??h.batches.length);
    button.querySelector('small').textContent=counter;
    button.title=uiText('AI 批注版本信息 · {0}',counter);
    button.setAttribute('aria-description',uiText('当前版／总版 {0}',counter));
    if(dialog.open && last!==h)render(s);
  }
  return refresh;
}
