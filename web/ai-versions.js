export const aiTypes = {highlight:'高亮',region:'区域',text:'无源文字',link:'链接',ink:'笔迹',image:'图片'};
export function pageRange(scope) {
  if(!scope?.start || !scope.end)return null;
  const first=scope.start.pageIndex+1, last=scope.end.pageIndex+1;
  return [first,Math.max(first,last-(scope.end.y===0?1:0))];
}

// Version numbers are one-based positions in this append-only summary. Parent
// numbers retain forks even after their replay snapshots have been discarded.
export function versionsOf(history) {
  if(history?.audit)return history.audit;
  const seen=new Set();
  const versions=(history?.batches||[]).map((batch,index)=>{
    const origins=batch.changes.filter(c=>!c.before&&c.after&&!seen.has(c.id)).map(c=>c.id);
    for(const id of origins)seen.add(id);
    return {id:batch.id,parent:index,at:null,pages:pageRange(batch.scope),counts:null,ops:null,origins,adopted:[]};
  });
  return {current:history?.cursor||0,versions};
}

const emptyMembers=new Set(),memberCache=new WeakMap();
export function currentAiMembers(history){
  if(!history)return emptyMembers;
  if(memberCache.has(history))return memberCache.get(history);
  const audit=versionsOf(history),version=audit.versions[audit.current-1];
  const batch=version&&history.batches.find(item=>item.id===version.id);
  const members=new Set(batch?batch.changes.filter(change=>change.after).map(change=>change.id):version?.origins||[]);
  memberCache.set(history,members);
  return members;
}

export function withVersionSummary(history) {
  if(!history?.batches.length || history.audit)return history;
  return {...history,audit:versionsOf(history)};
}

function describeChanges(changes, ops) {
  const pages = new Set(), topics = new Set(), kinds = new Set();
  for (const {before, after} of changes) {
    for (const note of [before, after]) {
      if (Number.isInteger(note?.pageIndex)) pages.add(note.pageIndex + 1);
    }
    const note = after || before;
    kinds.add(aiTypes[note.type]);
    if (topics.size >= 2) continue;
    const text = note.comment?.trim() || note.description?.trim() || note.quote?.trim() ||
      (note.target?.kind === 'object' ? '对象链接' : note.target ? `跳至第 ${note.target.pageIndex + 1} 页` : '');
    if (text) {
      const firstLine = text.split(/[\r\n]/, 1)[0].replace(/\s+/g, ' ');
      const chars = Array.from(firstLine.slice(0, 80));
      topics.add(chars.length > 36 ? chars.slice(0, 36).join('') + '…' : firstLine);
    }
  }
  const sorted = [...pages].sort((a,b) => a-b);
  let where = '';
  if (sorted.length > 3) where = `第 ${sorted[0]}–${sorted.at(-1)} 页中的 ${sorted.length} 页`;
  else if (sorted.length) where = `第 ${sorted.join('、')} 页`;
  const actions = [[ops.added, '新增'], [ops.updated, '修改'], [ops.deleted, '删除']]
    .filter(([count]) => count).map(([count, verb]) => verb + ' ' + count + ' 条').join('、');
  const subject = topics.size ? [...topics].map(t => '“' + t + '”').join('、') : [...kinds].join('、');
  return `${where}${actions}批注，涉及${subject}。`;
}

export function appendVersion(history,batch,notes,summary='') {
  const audit=versionsOf(history);
  const counts={total:0,highlight:0,region:0,text:0,link:0},ops={added:0,updated:0,deleted:0},origins=[];
  for(const n of notes){
    if(n.type!=='ink'||!n.inkOnly||n.ai)counts.total++;
    if(n.ai===true && Object.hasOwn(aiTypes,n.type))counts[n.type]=(counts[n.type]||0)+1;
  }
  for(const c of batch.changes){
    if(!c.before){ops.added++;origins.push(c.id);}
    else if(!c.after)ops.deleted++;
    else ops.updated++;
  }
  const entry={id:batch.id,parent:audit.current,at:new Date().toISOString(),pages:pageRange(batch.scope),
    counts,ops,origins,adopted:[],summary:summary.trim().replace(/\s+/g,' ') || describeChanges(batch.changes,ops)};
  return {current:audit.versions.length+1,versions:[...audit.versions,entry]};
}

export function stepVersion(history,batch,undo) {
  const audit=versionsOf(history),index=audit.versions.findIndex(v=>v.id===batch.id);
  return index<0?audit:{...audit,current:undo?audit.versions[index].parent:index+1};
}

export function recordAdoptions(history,ordinary,restored,parked) {
  const audit=versionsOf(history),add=new Map();
  for(const [id,note] of ordinary){
    const original=parked.get(id)?.origin||note;
    add.set(id,{id,page:original.pageIndex+1,type:original.type,
      text:Array.from((original.comment||original.description||original.quote||'').trim()).slice(0,160).join('')});
  }
  let changed=false;
  const versions=audit.versions.map(v=>{
    const entries=v.adopted.filter(a=>!restored.has(a.id));
    for(const id of v.origins){
      if(add.has(id)&&!entries.some(a=>a.id===id))entries.push(add.get(id));
    }
    if(entries.length===v.adopted.length&&entries.every((a,i)=>a===v.adopted[i]))return v;
    changed=true;return {...v,adopted:entries};
  });
  return changed?{...audit,versions}:(audit.versions.length?audit:undefined);
}
