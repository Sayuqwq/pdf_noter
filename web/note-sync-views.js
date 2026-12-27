import {uiText} from './ui-language.js';
import {commitBranches,commitGraph,commitPath} from './note-sync-graph.js';

const NS='http://www.w3.org/2000/svg';
function el(tag,text,cls) {
  const node=document.createElement(tag);
  if(text!==undefined)node.textContent=text;
  if(cls)node.className=cls;
  return node;
}
function svg(tag,attrs) {
  const node=document.createElementNS(NS,tag);
  for(const [key,value] of Object.entries(attrs))node.setAttribute(key,value);
  return node;
}
function appendBranches(meta,commit){
  const branches=commitBranches(commit);
  if(!branches.length)return;
  const group=el('div',undefined,'sync-branches');
  const label=el('span',uiText('分支'),'sync-branch-label');
  const icon=svg('svg',{viewBox:'0 0 16 16','aria-hidden':true});
  icon.append(svg('path',{d:'M4 5v6m0-2c5 0 8-1 8-4'}));
  for(const [cx,cy] of [[4,3],[4,13],[12,3]])icon.append(svg('circle',{cx,cy,r:1.7}));
  label.prepend(icon);
  const tags=el('span',undefined,'sync-branch-list');
  group.append(label,tags);
  for(const branch of branches){
    const prefix=branch.kind==='local'?uiText('本地')+' ':branch.kind==='remote'?uiText('远端')+' ':'';
    const tag=el('span',prefix+branch.label,'sync-branch');
    tag.dataset.kind=branch.kind;
    if(branch.color)tag.style.color=branch.color;
    tags.append(tag);
  }
  meta.append(group);
}
export function drawCommits(host,history=[],numbers=[]) {
  if(!history.length){host.replaceChildren(el('p','尚无本地提交记录。'));return;}
  const {columns,width,nodes,edges}=commitGraph(history,numbers);
  const tree=el('div',undefined,'sync-commit-tree');
  tree.style.setProperty('--graph-width',width+'px');
  const header=el('div',undefined,'sync-commit-columns');
  for(const column of columns){
    const label=el('span',column.label);
    label.style.width=column.size+'px';
    label.style.color=column.color;
    header.append(label);
  }
  const list=el('div',undefined,'sync-commit-list');
  const rows=history.map(commit=>{
    const row=el('div',undefined,'sync-commit'),meta=el('div');
    meta.translate=false;
    const date=new Date(commit.date);
    meta.append(el('strong',commit.subject||commit.oid.slice(0,8)),el('small',[commit.device,Number.isNaN(+date)?commit.date:date.toLocaleString(),commit.oid.slice(0,8)].filter(Boolean).join(' · ')));
    appendBranches(meta,commit);
    row.append(meta);
    return row;
  });
  // One SVG spans the whole list, so a wrapped subject or ref cannot break a line.
  const graph=svg('svg',{width,height:'100%','aria-hidden':true});
  const paths=edges.map(()=>svg('path',{}));
  const dots=nodes.map(node=>svg('circle',{cx:node.x,r:4.5,fill:node.color}));
  graph.append(...paths,...dots);
  list.append(...rows,graph);
  tree.append(header,list);
  host.replaceChildren(tree);
  const observer=new ResizeObserver(()=>{
    const bounds=graph.getBoundingClientRect();
    if(!bounds.width)return;
    const scale=width/bounds.width;
    const centers=rows.map(row=>{
      const box=row.getBoundingClientRect();
      return (box.top-bounds.top+box.height/2)*scale;
    });
    paths.forEach((path,i)=>path.setAttribute('d',commitPath(edges[i],centers)));
    dots.forEach((dot,i)=>dot.setAttribute('cy',centers[i]));
  });
  for(const row of rows)observer.observe(row);
  return ()=>observer.disconnect();
}
export function drawLibrary(host,notes,onPick) {
  host.replaceChildren();const root={children:new Map()};
  for(const note of notes){
    let node=root;
    for(const part of note.path.split('/').filter(Boolean)){
      if(!node.children.has(part))node.children.set(part,{children:new Map()});
      node=node.children.get(part);
    }
    node.note=note;
  }
  function render(node,parent){
    for(const [name,entry] of [...node.children].sort(([a],[b])=>a.localeCompare(b))){
      if(entry.note){
        const button=el('button',name,'panel-action');button.type='button';button.title=entry.note.path;
        button.addEventListener('click',()=>onPick(entry.note));parent.append(button);
      }
      if(entry.children.size){
        const folder=el('details');
        folder.open=true;
        folder.append(el('summary',name));
        parent.append(folder);
        render(entry,folder);
      }
    }
  }
  render(root,host);
}
const absent=value=>value==null||(Array.isArray(value)&&!value.length);
const noteTypes={text:'批注框',region:'区域',highlight:'高亮',ink:'笔迹',link:'链接',image:'图片'};
function describe(value){
  if(absent(value))return '已删除';
  if(Array.isArray(value))return value.map(describe).join('\n\n');
  if(typeof value==='string')return value;
  if(value.aiHistory)return describe(value.aiHistory)+'\n'+describe(value.notes);
  if(value.batches)return 'AI 批次 '+value.cursor+' / '+value.batches.length;
  if(value.type){
    const lines=[noteTypes[value.type]||value.type];
    const text=value.commentSource||value.comment||value.description||value.quote;
    if(text)lines.push(text);
    if(value.target)lines.push(value.target.kind==='object'?'目标 '+value.target.id:'链接到第 '+(value.target.pageIndex+1)+' 页');
    if(value.assetId)lines.push('图片 '+value.assetId.slice(0,12));
    if(value.position)lines.push('位置 '+[value.position.x,value.position.y].map(v=>Math.round(v*100)/100).join(', '));
    if(value.cardSize)lines.push('尺寸 '+[value.cardSize.width,value.cardSize.height].map(Math.round).join(' × '));
    if(value.color)lines.push('颜色 '+value.color);
    if(value.style)lines.push('样式 '+({outline:'边框',underline:'下划线',light:'高亮'}[value.style]||value.style));
    return lines.join('\n');
  }
  return JSON.stringify(value,null,2);
}
function conflictSummary(item){
  if(item.kind==='order')return '双方都调整了图层顺序';
  if(item.kind==='ai-history')return 'AI 批次与关联记录须一起选择';
  if(item.kind==='pdf')return '原文版本不同';
  if(absent(item.local))return '本机删除，远端修改';
  if(absent(item.remote))return '本机修改，远端删除';
  if(absent(item.base))return '双方分别新增了同一对象';
  if(item.kind==='binding')return '请选择整组绑定对象';
  if(item.kind==='translation')return '译本有不同修改';
  return '双方修改了同一对象';
}
function preview(side,label,value,meta=''){
  const panel=el('section',undefined,'sync-compare-side');
  panel.dataset.side=side;
  const title=el('strong',label);
  panel.append(title);
  if(meta){const info=el('small',meta);info.translate=false;panel.append(info);}
  const content=el('div',side==='base'&&absent(value)?'尚不存在':describe(value),'sync-compare-body');
  content.translate=absent(value);
  if(absent(value))content.classList.add('is-deleted');
  panel.append(content);
  if(!absent(value)&&typeof value==='object'){
    const raw=el('details',undefined,'sync-compare-raw');
    raw.append(el('summary','完整记录'));
    raw.ontoggle=()=>{
      if(raw.open&&!raw.querySelector('pre')){
        const pre=el('pre',JSON.stringify(value,null,2));pre.translate=false;raw.append(pre);
      }
    };
    panel.append(raw);
  }
  return panel;
}
function manualFields(panel,item,decision,commit) {
  panel.replaceChildren();
  const source=el('select');source.setAttribute('aria-label','以哪一侧为基础');
  source.append(new Option('以本机为基础','local'),new Option('以远端为基础','remote'));
  source.value=decision?.from||'local';panel.append(source);
  const inputs=el('div',undefined,'sync-manual');panel.append(inputs);
  function refresh(){
    inputs.replaceChildren();const side=item[source.value];const note=(Array.isArray(side)?side[0]:side)||{};
    const fields=Array.isArray(item.editable)?item.editable:Object.keys(item.editable||{});
    for(const field of fields){
      const key=typeof field==='string'?field:field.key;
      if(!key)continue;
      const prior=decision?.from===source.value?decision.changes:null;
      if(key==='position'){
        for(const prop of ['x','y']){
          const pos=note.position||{},val=prior?.position?.[prop]??pos[prop];
          if(typeof val!=='number')continue;
          const label=el('label',prop==='x'?'水平位置':'垂直位置'),input=el('input');
          input.type='number';input.step='any';input.value=val;input.name='position.'+prop;
          label.append(input);inputs.append(label);
        }
      }else{
        const label=el('label',({commentSource:'批注正文',comment:'批注文字',description:'链接说明',text:'文字'})[key]||key);
        const input=el('textarea');input.name=key;input.value=prior?.[key]??note[key]??(key==='commentSource'?note.comment:'')??'';
        label.append(input);inputs.append(label);
      }
    }
  }
  source.onchange=refresh;refresh();
  const save=el('button','采用编辑结果','panel-action');save.type='button';save.onclick=()=>{
    const changes={};
    for(const field of inputs.querySelectorAll('[name]')){
      if(field.type==='number'){
        if(!Number.isFinite(field.valueAsNumber)){field.reportValidity();return;}
        changes.position={...notePosition(),...changes.position,[field.name.slice(9)]:field.valueAsNumber};
      }else changes[field.name]=field.value;
    }
    function notePosition(){const side=item[source.value];return (Array.isArray(side)?side[0]:side)?.position||{};}
    commit({choice:'manual',from:source.value,changes});
  };
  panel.append(save);
}
export function conflictView(host,{decide,finish,navigate,fail}) {
  const list=host.querySelector('.sync-items'),detail=host.querySelector('.sync-detail'),done=host.querySelector('[data-finish]');
  let session=null,items=[],index=0,stamp='',busy=false;
  function updateButtons(){
    const blocked=busy||!!session?.syncApplying;
    done.disabled=blocked||!items.length||items.some(item=>!item.decision)||!!detail.querySelector('[data-editing]');
    for(const button of detail.querySelectorAll('button,input,textarea,select'))button.disabled=blocked;
    for(const button of host.querySelectorAll('[data-nav]'))button.disabled=blocked||!items[index+Number(button.dataset.nav)];
  }
  function go(i,jump=true){
    index=Math.max(0,Math.min(items.length-1,i));
    const item=items[index];if(!item)return;
    [...list.children].forEach((node,i)=>node.setAttribute('aria-selected',String(i===index)));
    list.children[index]?.scrollIntoView({block:'nearest'});detail.replaceChildren();
    const sides=el('div',undefined,'sync-compare');
    const data=session.syncState, conflict=data.conflict;
    const remote=data.history?.find(h=>h.oid===conflict.remote);
    const heading=el('div',conflictSummary(item),'sync-reason');
    const base=el('details',undefined,'sync-base');
    base.append(el('summary','查看共同版本'),preview('base','共同版本',item.base,conflict.base?.slice(0,8)));
    for(const [label,key] of [['本机','local'],['远端','remote']]){
      const meta=key==='remote'?[remote?.device,conflict.remote?.slice(0,8)].filter(Boolean).join(' · '):uiText('本机保存版本');
      sides.append(preview(key,label,item[key],meta));
    }
    detail.append(heading,sides,base);
    const actions=el('div',undefined,'sync-options'),manual=el('div',undefined,'sync-manual');
    detail.append(actions,manual);
    const choice=typeof item.decision==='string'?item.decision:item.decision?.choice;
    const invoke=async decision=>{
      if(busy||!session||session.syncApplying)return;const s=session;busy=true;updateButtons();
      try{
        await decide(s,item.signature,decision);
        if(s===session&&items[index]?.signature===item.signature){
          const next=items.findIndex((row,k)=>k>index&&!row.decision);
          if(next>=0)go(next);
        }
      }catch(error){fail(error);}finally{busy=false;updateButtons();}
    };
    for(const type of item.choices||[]){
      const name=({local:'采用本机',remote:'采用远端',both:'保留双方',manual:'手动合并'})[type]||type;
      const btn=el('button',(['local','remote'].includes(type)&&absent(item[type]))?name+'（删除）':name,'panel-action');
      btn.type='button';btn.setAttribute('aria-pressed',String(choice===type));
      btn.onclick=()=>{
        if(type==='manual'){
          manualFields(manual,item,item.decision,invoke);manual.dataset.editing='true';updateButtons();
        }else invoke({choice:type});
      };actions.append(btn);
    }
    if(choice==='manual')manualFields(manual,item,item.decision,invoke);
    manual.oninput=()=>{manual.dataset.editing='true';updateButtons();};
    updateButtons();
    if(jump)navigate(session,item);
  }
  function show(s,conflict){
    host.hidden=!conflict;
    if(!conflict){session=null;items=[];stamp='';return;}
    const key=JSON.stringify([s.doc.id,conflict.id,conflict.items.map(i=>[i.signature,i.decision])]);
    if(session===s&&key===stamp){updateButtons();return;}
    const prev=session===s?items[index]?.key:null;
    stamp=key;session=s;items=conflict.items;list.replaceChildren();
    for(const [i,item] of items.entries()){
      const b=el('button',(item.decision?'✓ ':'')+(item.page?'P. '+item.page+' · ':''));
      const label=el('span',item.label);
      if(item.kind==='note')label.translate=false;
      b.append(label);
      b.setAttribute('role','option');b.dataset.resolved=String(!!item.decision);b.onclick=()=>go(i);list.append(b);
    }
    const count=items.filter(i=>i.decision).length;
    host.querySelector('[data-progress]').textContent=count+' / '+items.length;
    go(Math.max(0,items.findIndex(i=>i.key===prev)),false);
  }
  done.onclick=async()=>{if(done.disabled||!session)return;busy=true;updateButtons();try{await finish(session);}catch(error){fail(error);}finally{busy=false;updateButtons();}};
  for(const btn of host.querySelectorAll('[data-nav]'))btn.onclick=()=>go(index+Number(btn.dataset.nav));
  window.addEventListener('keydown',event=>{
    if(!session||host.hidden||event.isComposing||event.keyCode===229||event.ctrlKey||event.altKey||event.shiftKey||
      event.target.closest?.('input,textarea,select,[contenteditable=true],dialog[open],#pdf-search-panel'))return;
    if(!['ArrowUp','ArrowDown'].includes(event.key))return;
    event.preventDefault();event.stopImmediatePropagation();go(index+(event.key==='ArrowUp'?-1:1));
  },true);
  const handle=host.querySelector('header');let drag;
  handle.onpointerdown=e=>{if(e.button!==0)return;const r=host.getBoundingClientRect();drag={id:e.pointerId,x:e.clientX-r.left,y:e.clientY-r.top};handle.setPointerCapture(e.pointerId);e.preventDefault();};
  handle.onpointermove=e=>{
    if(drag?.id!==e.pointerId)return;
    host.style.left=Math.max(0,Math.min(innerWidth-host.offsetWidth,e.clientX-drag.x))+'px';
    host.style.top=Math.max(0,Math.min(innerHeight-host.offsetHeight,e.clientY-drag.y))+'px';host.style.right='auto';
  };
  handle.onlostpointercapture=()=>{drag=null;};
  return {show};
}
export function changeText(changes){
  if(typeof changes==='string')return changes;
  const labels={added:'新增批注',modified:'修改批注',updated:'修改',removed:'删除',deleted:'删除批注',translationsChanged:'译本变更',pdfChanged:'原文变更',aiHistoryChanged:'AI 历史变更',translations:'译本',notes:'批注',pdf:'原文',aiHistory:'AI 批次',assets:'附件',pages:'页码'};
  return Object.entries(changes||{}).filter(([,v])=>v&&(!Array.isArray(v)||v.length)).map(([k,v])=>{
    const value=Array.isArray(v)?v.slice(0,20).join('、'):typeof v==='object'?changeText(v):v;
    return (labels[k]?uiText(labels[k]):k)+' '+value;
  }).join(' · ');
}
