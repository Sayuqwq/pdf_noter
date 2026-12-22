import {uiText} from './ui-language.js';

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
export function drawCommits(host,history=[]) {
  host.replaceChildren();
  if(!history.length){host.append(el('p','尚无本地提交记录。'));return;}
  let lanes=[];
  for(const commit of history){
    let col=lanes.indexOf(commit.oid);
    if(col<0){col=lanes.length;lanes.push(commit.oid);}
    const before=[...lanes], parents=commit.parents||[];
    lanes.splice(col,1,...parents.filter(p=>!lanes.includes(p)));
    const x=i=>8+12*i;
    const graph=svg('svg',{width:16+12*Math.max(before.length,lanes.length),height:42,'aria-hidden':true});
    function line(a,b,c,d){graph.append(svg('path',{d:'M'+x(a)+' '+b+' L'+x(c)+' '+d,stroke:'currentColor',fill:'none'}));}
    before.forEach((oid,i)=>{
      if(i===col){line(i,0,i,21);return;}
      const end=lanes.indexOf(oid);if(end>=0)line(i,0,end,42);
    });
    for(const parent of parents)line(col,21,lanes.indexOf(parent),42);
    graph.append(svg('circle',{cx:x(col),cy:21,r:3.5,fill:'currentColor'}));
    const row=el('div',undefined,'sync-commit'),meta=el('div');
    meta.translate=false;
    const date=new Date(commit.date);const refs=Array.isArray(commit.refs)?commit.refs.join(' · '):'';
    meta.append(el('strong',commit.subject||commit.oid.slice(0,8)),el('small',[commit.device,Number.isNaN(+date)?commit.date:date.toLocaleString(),commit.oid.slice(0,8),refs].filter(Boolean).join(' · ')));
    row.append(graph,meta);host.append(row);
  }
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
        const folder=el('details');folder.open=node===root;folder.append(el('summary',name));parent.append(folder);render(entry,folder);
      }
    }
  }
  render(root,host);
}
function describe(value){
  if(value==null)return '已删除';
  if(Array.isArray(value))return value.length?value.map(describe).join('\n').slice(0,500):'已删除';
  if(typeof value==='string')return value.slice(0,500);
  const note=value.note||value;
  const text=note.commentSource||note.comment||note.description||note.label||note.quote||note.name;
  if(typeof text==='string'&&text.trim())return (text+(note.position?' · '+JSON.stringify(note.position):'')).slice(0,500);
  return JSON.stringify(value,(key,val)=>typeof val==='string'&&val.length>240?val.slice(0,240)+'…':val).slice(0,420);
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
      if(key==='position'){
        for(const prop of ['x','y']){
          const pos=note.position||{},val=decision?.changes?.position?.[prop]??pos[prop];
          if(typeof val!=='number')continue;
          const label=el('label',prop==='x'?'水平位置':'垂直位置'),input=el('input');
          input.type='number';input.step='any';input.value=val;input.name='position.'+prop;
          label.append(input);inputs.append(label);
        }
      }else{
        const label=el('label',({commentSource:'批注正文',comment:'批注文字',description:'链接说明',text:'文字'})[key]||key);
        const input=el('textarea');input.name=key;input.value=decision?.changes?.[key]??note[key]??'';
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
    done.disabled=blocked||!items.length||items.some(item=>!item.decision);
    for(const button of detail.querySelectorAll('button'))button.disabled=blocked;
  }
  function go(i,jump=true){
    index=Math.max(0,Math.min(items.length-1,i));
    const item=items[index];if(!item)return;
    [...list.children].forEach((node,i)=>node.setAttribute('aria-selected',String(i===index)));
    list.children[index]?.scrollIntoView({block:'nearest'});detail.replaceChildren();
    const sides=el('dl');
    for(const [label,key] of [['本机','local'],['远端','remote']]){
      const value=item[key], preview=el('dd',describe(value));
      // Only the empty-side label belongs to the UI. The preview is user content.
      if(value!=null&&(!Array.isArray(value)||value.length))preview.translate=false;
      sides.append(el('dt',label),preview);
    }
    detail.append(sides);
    const actions=el('div',undefined,'sync-options'),manual=el('div',undefined,'sync-manual');
    detail.append(actions,manual);
    const choice=typeof item.decision==='string'?item.decision:item.decision?.choice;
    const invoke=async decision=>{
      if(busy||!session||session.syncApplying)return;const s=session;busy=true;updateButtons();
      try{await decide(s,item.signature,decision);}catch(error){fail(error);}finally{busy=false;updateButtons();}
    };
    for(const type of item.choices||[]){
      const btn=el('button',({local:'采用本机',remote:'采用远端',both:'保留双方',manual:'手动合并'})[type]||type,'panel-action');
      btn.type='button';btn.setAttribute('aria-pressed',String(choice===type));
      btn.onclick=()=>type==='manual'?manualFields(manual,item,item.decision,invoke):invoke({choice:type});actions.append(btn);
    }
    if(choice==='manual')manualFields(manual,item,item.decision,invoke);
    updateButtons();
    if(jump)navigate(session,item);
  }
  function show(s,conflict){
    host.hidden=!conflict;
    if(!conflict){session=null;items=[];stamp='';return;}
    const key=JSON.stringify([s.doc.id,conflict.id,conflict.items.map(i=>[i.signature,i.decision])]);
    if(key===stamp){updateButtons();return;}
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
