"""Three-way merge of validated logical snapshots. Decisions are bound to their three input values."""
from copy import deepcopy
import uuid

from note_sync_snapshot import SnapshotError, referenced_assets, snapshot_id, validate
from sidecar import empty_ai_history


def _result(base, local, remote):
    if local == remote or remote == base:
        return True,local
    if local == base:
        return True,remote
    return False,local


def _index(snapshot):
    return {n['id']:n for n in snapshot['annotations']} if snapshot else {}


def _root(snapshot):
    return (snapshot.get('ocrLineage') or [[snapshot['pdfSha256']]])[0][0]


def _pdf(snapshot):
    return {k:snapshot[k] for k in ('pdfSha256','pageCount','geometrySha256','ocrLineage')} if snapshot else None


def _ancestors(snapshot):
    return {a for a,b in snapshot['ocrLineage']}


def _groups(indices, histories):
    parents = {}
    def find(key):
        parents.setdefault(key,key)
        while parents[key]!=key:
            parents[key]=parents[parents[key]]
            key=parents[key]
        return key
    def link(a,b):
        parents[find(a)]=find(b)
    for values in indices:
        for key,n in values.items():
            find(key)
            for alias in (n.get('positionLinkId'), n.get('cardOrigin',{}).get('id'), n.get('cardAnchorId')):
                if alias:
                    link(key,alias)
    ai_ids = set()
    if any(h != histories[0] for h in histories[1:]):
        for h in histories:
            for batch in h['batches']:
                ai_ids.update(change['id'] for change in batch['changes'])
        # The audit can outlive replay snapshots. Preserve adopted IDs in its unit.
        for h in histories:
            for version in h.get('audit',{}).get('versions',[]):
                ai_ids.update(item['id'] for item in version['adopted'])
                ai_ids.update(version['origins'])
        if ai_ids:
            first=min(ai_ids)
            for i in ai_ids:
                link(first,i)
    groups={}
    for key in set().union(*(idx.keys() for idx in indices)):
        groups.setdefault(find(key),[]).append(key)
    ai_root=find(min(ai_ids)) if ai_ids else None
    return [(sorted(ids),g==ai_root) for g,ids in sorted(groups.items())],ai_root is not None and ai_root in groups


def _unit(index,ids,history=None):
    notes=[index[i] for i in ids if i in index]
    return dict(notes=notes,aiHistory=history) if history is not None else notes


# Treat the editor's multiple representations of one value as a unit. Only
# independent, known-safe changes may be composed without a user's decision.
_FIELDS = (
    {"comment","commentSource","commentHtml"}, {"position","cardPageIndex","pageIndex"},
    {"cardSize"}, {"description"}, {"color"}, {"style"}, {"textColor"},
)


def _merge_single(base, local, remote):
    if any(n.get("ai") or n.get("importSource") for n in base+local+remote):
        return None
    def content(notes):
        return {k:v for k,v in notes[0].items() if k!="updatedAt"} if notes else None
    b,l,r = map(content,(base,local,remote))
    if l==r or l==b:
        return remote
    if r==b:
        return local
    if not b or not l or not r:
        return None
    movable = set.union(*_FIELDS)
    def rest(note):
        return {k:v for k,v in note.items() if k not in movable}
    if not rest(b)==rest(l)==rest(r):
        return None
    out = rest(b)
    for fields in _FIELDS:
        values = [{k:n[k] for k in fields if k in n} for n in (b,l,r)]
        automatic,result=_result(*values)
        if not automatic:
            return None
        out.update(result)
    stamp=max((n.get("updatedAt","") for n in local+remote),default="")
    if stamp or "updatedAt" in local[0] or "updatedAt" in remote[0]:
        out["updatedAt"]=stamp
    return [out]


def _clone_notes(notes, signature):
    def new(key):
        return str(uuid.uuid5(uuid.NAMESPACE_URL,'pdf-noter-sync:'+signature+':'+key))
    identities={i for n in notes for i in (n['id'],n.get('cardAnchorId'),n.get('cardOrigin',{}).get('id')) if i}
    copies=deepcopy(notes)
    for n in copies:
        n['id']=new(n['id'])
        if 'cardAnchorId' in n:
            n['cardAnchorId']=new(n['cardAnchorId'])
        if n.get('cardOrigin'):
            n['cardOrigin']['id']=new(n['cardOrigin']['id'])
        if n.get('positionLinkId') in identities:
            n['positionLinkId']=new(n['positionLinkId'])
        if n.get('target',{}).get('id') in identities:
            n['target']['id']=new(n['target']['id'])
    return copies


def _manual(note, changes, editable, stamp=None):
    if not isinstance(changes,dict) or set(changes)-set(editable) or not changes:
        raise SnapshotError('只能编辑获准的冲突字段')
    out=deepcopy(note)
    if 'commentSource' in changes:
        # Plain source edits clear obsolete rendered HTML. The reader renders the new Markdown.
        text=changes['commentSource']
        if not isinstance(text,str):
            raise SnapshotError('手工正文必须是文字')
        out.update(comment=text,commentSource=text,commentHtml='')
    for key in ('position','description'):
        if key in changes:
            out[key]=deepcopy(changes[key])
    if stamp:
        out['updatedAt']=stamp
    return [out]


def _ordered(common, orders, wanted):
    shared=set(common)
    # Insert non-common items after the closest preceding shared anchor on their branch.
    buckets={}
    seen=set()
    for order in orders:
        anchor=None
        for item in order:
            if item in shared:
                anchor=item
            elif item in wanted and item not in seen:
                buckets.setdefault(anchor,[]).append(item)
                seen.add(item)
    sequence=list(buckets.get(None,[]))
    for item in common:
        sequence.append(item)
        sequence.extend(buckets.get(item,[]))
    sequence.extend(sorted(wanted-shared-seen))
    return sequence


def _merge(base,local,remote,decisions):
    conflicts=[]
    def choose(kind,key,label,page,b,l,r,choices=('local','remote'),editable=(),force=False):
        automatic,value=_result(b,l,r)
        if automatic and not force:
            return value
        signature=snapshot_id([kind,key,b,l,r])
        conflicts.append(dict(key=key,kind=kind,label=label,page=page,signature=signature,base=b,local=l,remote=r,
                              choices=list(choices),editable=list(editable)))
        decision=decisions.get(signature,'local')
        side=decision.get('choice') if isinstance(decision,dict) else decision
        if side not in choices:
            raise SnapshotError('此冲突不支持指定操作')
        if side in ('local','remote'):
            return l if side=='local' else r
        if side=='both':
            return l+_clone_notes(r,signature)
        origin=decision.get('from')
        if origin not in ('local','remote'):
            raise SnapshotError('请指定手工修改的起始版本')
        return _manual((l if origin=='local' else r)[0],decision.get('changes'),editable,decision.get('at'))

    m=dict(format=1)
    ls,rs=local['pdfSha256'],remote['pdfSha256']
    if ls==rs:
        if local['geometrySha256']!=remote['geometrySha256'] or local['pageCount']!=remote['pageCount']:
            raise SnapshotError('相同原文的页面几何不一致')
        a,b=local['ocrLineage'],remote['ocrLineage']
        if a and b and a!=b and a[-len(b):]!=b and b[-len(a):]!=a:
            raise SnapshotError('原文的 OCR 换版来源不一致')
        chosen=_pdf(local if len(a)>=len(b) else remote)
    elif local['geometrySha256']!=remote['geometrySha256'] or local['pageCount']!=remote['pageCount']:
        raise SnapshotError('不同原文或 OCR 页面几何不兼容，保留现有文件')
    elif ls in _ancestors(remote):
        chosen=_pdf(remote)
    elif rs in _ancestors(local):
        chosen=_pdf(local)
    elif _root(local)==_root(remote):
        chosen=choose('pdf','original','两台设备分别完成了 OCR',None,_pdf(base),_pdf(local),_pdf(remote),force=True)
    else:
        raise SnapshotError('远端路径绑定的是不同的原 PDF')
    m.update(deepcopy(chosen))
    snapshots=(base,local,remote)
    indices=[_index(s) for s in snapshots]
    histories=[s['aiHistory'] if s else empty_ai_history() for s in snapshots]
    groups,ai_grouped=_groups(indices,histories)
    m['aiHistory']=deepcopy(histories[1])
    merged={}
    for ids,ai in groups:
        b,l,r=(_unit(idx,ids,histories[i] if ai else None) for i,idx in enumerate(indices))
        kind='ai-history' if ai else 'binding' if len(ids)>1 else 'note'
        key=kind+':'+snapshot_id(ids)
        samples=[idx[i] for idx in reversed(indices) for i in ids if i in idx]
        n=samples[0]
        text=n.get('quote') or n.get('description') or n.get('comment') or n['id']
        label=('AI 批次与关联对象' if ai else '绑定控件' if len(ids)>1 else str(text)[:80])
        choices=['local','remote']
        editable=[]
        if not ai and l and r and not any(n.get('ai') or n.get('importSource') for n in l+r):
            choices.append('both')
            if len(l)==len(r)==1 and l[0]['type']==r[0]['type']:
                if all('position' in n for n in (l[0],r[0])):
                    editable.append('position')
                if l[0]['type']=='link':
                    editable.append('description')
                elif all('comment' in n or 'commentSource' in n or n['type']=='text' for n in (l[0],r[0])):
                    editable.append('commentSource')
                if editable:
                    choices.append('manual')
        # Honor a saved choice from an older reader when its three exact
        # inputs are still current, even if a newer rule can combine them.
        decided=bool(decisions) and snapshot_id([kind,key,b,l,r]) in decisions
        result=_merge_single(b,l,r) if kind=='note' and not decided else None
        if result is None:
            result=choose(kind,key,label,n.get('cardPageIndex',n['pageIndex'])+1,b,l,r,choices,editable)
        if ai:
            m['aiHistory']=deepcopy(result['aiHistory'])
            result=result['notes']
        for note in result:
            if note['id'] in merged:
                raise SnapshotError('复制的关联对象标识重复')
            merged[note['id']]=deepcopy(note)
    if not ai_grouped:
        m['aiHistory']=deepcopy(choose('ai-history','ai-history','AI 批注历史',None,*histories))
    order=[list(idx) for idx in indices]
    shared=set(merged)&set(order[1])&set(order[2])
    if base is not None:
        shared &= set(order[0])
    b,l,r=([i for i in seq if i in shared] for seq in order)
    common=choose('order','order','控件图层顺序',None,b,l,r)
    m['annotations']=[merged[i] for i in _ordered(common,order[1:],set(merged))]
    editions=[s['translations'] if s else {} for s in snapshots]
    m['translations']={}
    for key in sorted(set().union(*(e.keys() for e in editions))):
        b,l,r=(e.get(key) for e in editions)
        edition=choose('translation','translation:'+key,'译本 '+key.replace('--',' → '),None,b,l,r)
        if edition:
            m['translations'][key]=deepcopy(edition)
    m['assets']=referenced_assets(m)
    return dict(merged=m,conflicts=conflicts)


def plan_merge(base,local,remote,decisions=None):
    return _merge(base,local,remote,decisions or {})


def resolve_merge(base,local,remote,decisions):
    plan=_merge(base,local,remote,decisions)
    if {c['signature'] for c in plan['conflicts']} - decisions.keys():
        raise SnapshotError('仍有待处理冲突')
    return validate(plan['merged'])


def change_summary(old,new):
    a,b=_index(old),_index(new)
    x,y=(old or {}).get('translations',{}),new['translations']
    return dict(added=len(b.keys()-a.keys()),deleted=len(a.keys()-b.keys()),
                modified=sum(a[i]!=b[i] for i in a.keys()&b.keys()),
                pdfChanged=(old or {}).get('pdfSha256')!=new['pdfSha256'],
                translationsChanged=sum(x.get(k)!=y.get(k) for k in x.keys()|y.keys()),
                aiHistoryChanged=(old or {}).get('aiHistory',empty_ai_history())!=new['aiHistory'])
