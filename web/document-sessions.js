import {withVersionSummary} from './ai-versions.js';
import {createDocumentHistory, semanticSnapshot} from './document-history.js';
import {emptyAiHistory,forgetSuppressedAiIds,reconcileHumanChanges,suppressedAiIds} from './ai-history.js';

export function documentSnapshot(notes,aiHistory) {
  if (!aiHistory?.batches?.length && !aiHistory?.audit?.versions.length) return semanticSnapshot(notes);
  // Adding known legacy version summaries on first edit is not a separate user change.
  return semanticSnapshot({notes,aiHistory:withVersionSummary(aiHistory)});
}

// Cards, the editor and pointer handlers hold these live note references.
function applyLiveRecords(notes, next) {
  if (notes === next) return;
  const existing = new Map(notes.map(note=>[note.id,note]));
  notes.length = 0;
  for (const updated of next) {
    const record = existing.get(updated.id);
    if (record && record !== updated) {
      for (const key of Object.keys(record)) if (!Object.hasOwn(updated,key)) delete record[key];
      Object.assign(record,updated);
    }
    notes.push(record || updated);
  }
}

export function adoptHumanChanges(session, notes=session.notes, before, ownership) {
  const edit = session.editSession, suppressed = new Set(suppressedAiIds(session.aiHistory));
  if (!session.aiHistory.batches.length && !suppressed.size && !ownership &&
      !edit?.aiOriginal && !notes.some(n=>n.ai) && !session.history.hasAi) return;
  before ??= session.history.current();
  let targetNotes = notes;
  if (edit?.aiOriginal) {
    // A composition can flush repeatedly or be saved before it closes. Diff
    // the edited object against its most recent live state, not an old save.
    const index = before.findIndex(n=>n.id===edit.id);
    if (edit.aiCheckpoint && index >= 0) before[index] = edit.aiCheckpoint;
    else if (edit.aiCheckpoint) before.push(edit.aiCheckpoint);
    else if (index >= 0) before.splice(index,1);
    const target = notes.find(n=>n.id===edit.id);
    if (target && suppressed.has(edit.id) &&
        ['comment','commentHtml','commentSource'].every(key=>target[key]===edit.aiOriginal[key])) {
      ownership = {...ownership, restore:[...new Set([...(ownership?.restore||[]),edit.id])]};
      // Keep independent changes to the editor's color or layout when typing
      // undo returns the three text representations to their entry values.
      targetNotes = notes.map(note=>note === target ? {...note,ai:true} : note);
    }
  }
  const result = reconcileHumanChanges(before,targetNotes,session.aiHistory,ownership);
  applyLiveRecords(notes,result.notes);
  session.aiHistory = result.aiHistory;
  if (edit?.aiOriginal) {
    const current = notes.find(n=>n.id===edit.id);
    edit.aiCheckpoint = current ? structuredClone(current) : null;
  }
  if (result.adopted.length || ownership?.restore?.length) {
    session.onAiOwnership?.([...new Set([...result.adopted,...(ownership?.restore||[])])]);
  }
}

export function createSession(color = '#c0ffb8') {
  const session={doc:null, handle:crypto.randomUUID(),editGeneration:0,aiHistory:emptyAiHistory(),savedAiHistory:emptyAiHistory(),notes:[], selected:null, selectedPart:null, editor:null, selection:null, color, tool:'select', penWidth:2,penCreateNote:false,eraserMode:'object',eraserDiameter:20,
    saving:null, conflict:false, pendingImage:null, savedSnapshot:'[]', savedNotes:[], editSession:null,
    history:createDocumentHistory(), viewState:null, recoveryDraft:null, recoveryDrafts:[], saveUncertain:false,
    saveAttempt:null, needsUpgrade:false, draftError:null, pendingUploads:new Set()};
  const history = session.history, commit = history.commit;
  function expireOwnership(ids) {
    // An open editor can still undo its own typing beyond the document stack.
    const expired = new Set(ids.filter(id=>id!==session.editSession?.aiOriginal?.id));
    if (expired.size) session.aiHistory=forgetSuppressedAiIds(session.aiHistory,expired);
    return expired;
  }
  history.commit = (notes,group,ownership,replacedFrom) => {
    // Only callers replacing whole records may supply the prior live array.
    // Editors mutate in place and must still compare with the stored snapshot.
    if(session.editSession)replacedFrom=undefined;
    adoptHumanChanges(session,notes,replacedFrom,ownership);
    const changed = commit(notes,group,suppressedAiIds(session.aiHistory),expireOwnership,replacedFrom);
    if (changed) session.editGeneration++;
    return changed;
  };
  for (const direction of ['undo','redo']) {
    const move = history[direction];
    history[direction] = () => {
      const notes = move((before,after) => {
        session.aiHistory = reconcileHumanChanges(before,after,session.aiHistory,{}).aiHistory;
      }, (target,ownership) => {
        const result = reconcileHumanChanges(session.notes,target,session.aiHistory,ownership);
        session.aiHistory = result.aiHistory;
        return result.notes;
      });
      if (notes) { session.notes = notes; session.editGeneration++; }
      return notes;
    };
  }
  return session;
}
export const sessionDirty = session => !!session.doc && documentSnapshot(session.notes,session.aiHistory) !== session.savedSnapshot;

// Restoring a draft can bring its own AI timeline. Rebase those objects as an
// external change, so the user's next Ctrl+Z operates on human notes only.
export function importDocumentDraft(session,notes,aiHistory){
  if(aiHistory){
    session.history.replaceAiBaseline(notes,aiHistory);
    session.aiHistory=structuredClone(aiHistory);
  }
  session.notes=notes;session.history.commit(notes);
}

/** Per-document queues survive tab closure; a clear always follows prior writes. */
export function createDraftStore(api, onError) {
  const queues = new Map();
  const known = new Map(), generations = new Map();
  const key = id => `pdf-noter-draft:${id}`;
  const recoveryKey = id => `pdf-noter-recovery:${id}`;
  function write(session, draft, recoveryDraft = session.recoveryDraft, clearAll = false) {
    const id = session.doc.id, archives = structuredClone(session.recoveryDrafts || []);
    // Freeze each draft exactly once at enqueue time. Reuse the same JSON
    // for browser recovery and the ordered server write, even after an undo.
    const draftJson=JSON.stringify(draft??null),recoveryJson=JSON.stringify(recoveryDraft||null);
    const generation = (generations.get(id) || 0) + 1; generations.set(id,generation);
    try {
      for (const [storageKey,json] of [[key(id),draftJson],[recoveryKey(id),recoveryJson]]) {
        if (json!=='null') localStorage.setItem(storageKey,json); else localStorage.removeItem(storageKey);
      }
    } catch { /* Disk draft below is independent of browser storage limits. */ }
    const next = (queues.get(id) || Promise.resolve()).catch(()=>{}).then(async () => {
      // A queued write may predate an archive created by the previous response.
      // Merge that archive unless this is an explicit complete clear.
      if(!clearAll){
        for(const item of known.get(id)?.recoveryDrafts || [])
          if(!archives.some(value=>JSON.stringify(value)===JSON.stringify(item)))archives.push(item);
      }
      const json=`{"draft":${draftJson},"recoveryDraft":${recoveryJson},"recoveryDrafts":${JSON.stringify(archives)}}`;
      // Large UTF-16 strings otherwise take the slow string upload path in
      // Chromium. Keep the same JSON and ordered, single-attempt POST.
      const body=json.length>64*1024?new Blob([json],{type:'application/json'}):json;
      const result=await api(`/api/documents/${id}/draft`,{method:'POST',headers:{'Content-Type':'application/json'},body});
      known.set(id,result);return result;
    });
    queues.set(id,next);
    next.then(result=>{if(generations.get(id)===generation){session.draftError=null;session.recoveryDrafts=result.recoveryDrafts || [];}},error=>{session.draftError=error;onError(error);});
    return next;
  }
  return {
    write,
    retain(session,knownDirty) {
      if (!session.doc) return Promise.resolve();
      // The reconciliation fingerprint can be reconstructed from this snapshot.
      // Storing both would duplicate an entire large document a third time.
      const attempt=session.saveAttempt;
      const draft = session.conflict || session.saveUncertain || session.saveAttempt || (knownDirty??sessionDirty(session)) ? {
        revision:session.doc.revision, annotations:session.notes, aiHistory:session.aiHistory, at:Date.now(),
        ...(attempt ? {saveAttempt:{documentId:attempt.documentId,revision:attempt.revision,
          annotations:attempt.annotations,aiHistory:attempt.aiHistory}} : {})
      } : null;
      return write(session,draft);
    },
    async read(id, preloaded) {
      await queues.get(id)?.catch(()=>{});
      // A prior tab can still be flushing a write when its replacement starts.
      const result = preloaded && !queues.has(id) ? preloaded : await api(`/api/documents/${id}/draft`);
      known.set(id,result);
      try {
        const local = JSON.parse(localStorage.getItem(key(id)));
        if (local && (!result.draft || Number(local.at)>Number(result.draft.at))) result.draft=local;
        result.recoveryDraft ||= JSON.parse(localStorage.getItem(recoveryKey(id)));
      } catch {}
      return result;
    },
    flush(id) { return queues.get(id) || Promise.resolve(); }
  };
}
