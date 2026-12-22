import {semanticSnapshot} from './document-history.js';
import {appendVersion,recordAdoptions,stepVersion} from './ai-versions.js';

const limit = 120;
const types = new Set(['highlight', 'region', 'text', 'link', 'ink', 'image']);
const cosmetics = ['position', 'cardSize', 'color', 'style', 'textColor', 'cardPageIndex'];
const clone = value => structuredClone(value);
const same = (a, b) => semanticSnapshot(a) === semanticSnapshot(b);
export const emptyAiHistory = () => ({cursor:0, batches:[]});

// A saved history contains only changes that AI can still act on. While the
// human undo stack exists, keep its adopted objects and the original batch
// boundaries alongside that projection. Only the eligible replay snapshots and
// the append-only version summary survive a save.
const timelines = new WeakMap();
const noAdoptions = new Map();

function timeline(history) {
  return timelines.get(history) || {full:history, suppressed:noAdoptions};
}

// Include the parked versions needed when human undo restores AI ownership.
export function updateAiCardLayout(history,update) {
  const {full,suppressed}=timeline(history);
  let changed=false;
  for(const batch of full.batches) for(const change of batch.changes) {
    for(const key of ['before','after']){
      const previous=change[key],next=update(previous);
      if(next!==previous){change[key]=next;changed=true;}
    }
  }
  for(const value of suppressed.values()){
    value.note=update(value.note);
    value.origin=update(value.origin);
  }
  return changed;
}

export function suppressedAiIds(history) {
  return timeline(history).suppressed.keys();
}

function insertMissing(visible, logical, getNote) {
  const present = new Set(visible.map(note => note.id));
  let next = null;
  for (let i=logical.length-1;i>=0;i--) {
    const note = logical[i];
    if (present.has(note.id)) next = note;
    else {
      const addition = getNote(note);
      if (!addition) continue;
      const slot = next ? visible.findIndex(record => record.id === next.id) : Math.min(i,visible.length);
      visible.splice(slot,0,addition);
      next = addition;
    }
  }
  return visible;
}

function replaceRecords(notes, versions, logical) {
  if (!versions.size) return notes;
  const missing = new Map(versions), result = [];
  for (const note of notes) {
    const replacement = versions.get(note.id);
    if (!replacement) result.push(note);
    else {
      if (replacement.note) result.push(replacement.note);
      missing.delete(note.id);
    }
  }
  if (logical && missing.size) return insertMissing(result,logical,note => missing.get(note.id)?.note);
  const additions = [...missing.values()].filter(entry => entry.note).sort((a,b) => a.index-b.index);
  for (const {note,index} of additions) result.splice(Math.min(index,result.length),0,note);
  return result;
}

function excludeChanges(full, ids) {
  const batches = [];
  let cursor = 0;
  full.batches.forEach((batch,i) => {
    const changes = batch.changes.filter(change => !ids.has(change.id));
    if (!changes.length) return;
    batches.push(changes.length === batch.changes.length ? batch : {...batch,changes});
    if (i < full.cursor) cursor++;
  });
  return {cursor,batches};
}

function projectHistory(full, suppressed) {
  if (!suppressed.size) return full;
  const visible = excludeChanges(full,suppressed);
  timelines.set(visible,{full,suppressed});
  return visible;
}

export function forgetSuppressedAiIds(history, ids) {
  const {full,suppressed} = timeline(history);
  const finished = new Set([...ids].filter(id => suppressed.has(id)));
  if (!finished.size) return history;
  const parked = new Map(suppressed);
  for (const id of finished) parked.delete(id);
  const visible = {...history};
  if (parked.size) timelines.set(visible,{full:excludeChanges(full,finished),suppressed:parked});
  return visible;
}

function cosmeticKeys(note) {
  // An image's rectangle is its display box. Replacing its asset or editing
  // its caption still transfers ownership to the reader.
  if(note.type==='image')return [...cosmetics,'pageIndex','surface','rects'];
  return note.type === 'text' || note.type === 'link' ? [...cosmetics, 'pageIndex'] : cosmetics;
}

function copyField(target, source, key) {
  if (Object.hasOwn(source, key)) target[key] = clone(source[key]);
  else delete target[key];
}

function content(note) {
  const fields = {...note};
  for (const key of cosmeticKeys(note)) delete fields[key];
  return fields;
}

// A rigid move of a region is placement. Reshaping it, changing its page
// or editing its caption still crosses the human ownership boundary.
function regionTranslation(note, next) {
  const rects = note.rects, moved = next.rects;
  if (note.type !== 'region' || !rects?.length || moved?.length !== rects.length) return null;
  const dx = moved[0][0] - rects[0][0], dy = moved[0][1] - rects[0][1];
  if (!dx && !dy) return null;
  const equal = (a, b) => Math.abs(a - b) < 1e-9;
  return rects.every(([x,y,w,h], i) => {
    const r = moved[i];
    return equal(x+dx,r[0]) && equal(y+dy,r[1]) && equal(w,r[2]) && equal(h,r[3]);
  }) ? {dx,dy,from:rects} : null;
}

function translatedVersion(rects, update) {
  if (same(rects,update.translation.from)) return clone(update.note.rects);
  let {dx,dy} = update.translation;
  for (const [x,y,w,h] of rects) {
    dx = Math.max(-x,Math.min(1-x-w,dx));
    dy = Math.max(-y,Math.min(1-y-h,dy));
  }
  return rects.map(([x,y,w,h]) => [x+dx,y+dy,w,h]);
}

function newId(taken) {
  let id;
  do { id = crypto.randomUUID(); } while (taken.has(id));
  return id;
}

// Raw before records come from the initiating browser snapshot, never from
// client-supplied claims of ownership. All work below is private until success.
export function commitAiBatch(notes, history, changes, {scope=null, editingId=null, editingIds=new Set(), id, summary, placeHumanCopy} = {}) {
  history ??= emptyAiHistory();
  const {full,suppressed} = timeline(history);
  const result = {notes, aiHistory:history, applied:[], conflicts:[], skipped:[], maskedChanges:[]};
  if (id && (full.batches.some(batch => batch.id === id) || history.audit?.versions.some(v=>v.id===id))) return result;
  if (!Array.isArray(changes)) throw new Error('AI 批次需要提供操作列表。');
  const working = [...notes], seen = new Set(), entries = [];
  const order = suppressed.size ? replaceRecords(notes,suppressed).map(note => note.id) : null;
  const fullEntries = [];
  const taken = new Set(notes.flatMap(note => [note.id, note.cardOrigin?.id]));
  // Unlinking an absorbed standalone caption restores its original ID.
  for(const c of changes){
    const alias=c.before?.cardOrigin?.id;
    if(alias&&c.after?.cardOrigin?.id!==alias&&notes.some(n=>n.id===c.id&&n.ai&&n.cardOrigin?.id===alias))taken.delete(alias);
  }
  for (const key of suppressed.keys()) taken.add(key);
  for (const change of changes) {
    const {id:original, before, after} = change || {};
    if (typeof original !== 'string' || !original || original.length > 256 || seen.has(original) || (!before && !after) ||
        [before, after].some(note => note !== null && (!note || note.id !== original || !types.has(note.type))) ||
        (before && after && before.type !== after.type)) throw new Error('AI 批次中的批注或标识无效。');
    seen.add(original);
    let index = working.findIndex(note => note.id === original);
    const current = working[index];
    let output = after && {...clone(after), ai:true};
    if (!before) {
      if (taken.has(original)) throw new Error('新 AI 批注标识与已有批注重复。');
    } else {
      if (before.ai !== true) throw new Error('AI 只能修改或删除自己创建的批注。');
      if (suppressed.has(original) || current?.ai !== true || editingId === original || editingIds.has(original) || !same(content(current), content(before))) {
        if (!output) { result.skipped.push(original); continue; }
        output.id = newId(taken);
        for (const key of ['position','cardSize','pageIndex','cardPageIndex','rects']) copyField(output,before,key);
        delete output.cardOrigin;
        delete output.cardAnchorId;
         delete output.positionLinkId;
         delete output.importSource;
         if(current&&!current.ai)placeHumanCopy?.(output);
        output.createdAt = output.updatedAt || new Date().toISOString();
        result.conflicts.push({id:original, copyId:output.id});
        index = -1;
      } else if (output) {
        for (const key of cosmeticKeys(current)) {
          if (!same(current[key], before[key])) copyField(output,current,key);
        }
        if (same(current, output)) { result.skipped.push(original); continue; }
      }
    }
    const objectId = output?.id || original;
    const slot = index < 0 ? working.length : index;
    const entry = {id:objectId,index:slot,before:index < 0 ? null : clone(current),after:output && clone(output)};
    entries.push(entry);
    if (order) {
      const logicalIndex = index < 0 ? order.length : order.indexOf(objectId);
      fullEntries.push(slot === logicalIndex ? entry : {...entry,index:logicalIndex});
      if (index < 0) order.push(objectId);
      else if (!output) order.splice(logicalIndex,1);
    }
    if (output) { taken.add(objectId); working.splice(slot, index < 0 ? 0 : 1, output); }
    else working.splice(slot,1);
    result.applied.push(objectId);
  }
  if (entries.length) {
    const batch = {id:id || crypto.randomUUID(),scope:scope && clone(scope),changes:entries};
    const rawBatch = order ? {...batch,changes:fullEntries} : batch;
    const batches = [...full.batches.slice(0,full.cursor), rawBatch].slice(-limit);
    const next = {cursor:batches.length,batches};
    result.notes = working;
    result.aiHistory = next;
    if (order) {
      const kept = new Set(batches.map(b => b.id));
      const active = [...history.batches.slice(0,history.cursor).filter(b => kept.has(b.id)),batch];
      const parked = new Map(suppressed);
      order.forEach((id,index) => {
        const previous = parked.get(id);
        if (previous && previous.index !== index) parked.set(id,{...previous,index});
      });
      result.aiHistory = {cursor:active.length,batches:active};
      timelines.set(result.aiHistory,{full:next,suppressed:parked});
    }
    result.aiHistory.audit=appendVersion(history,batch,working,summary);
  }
  return result;
}

function replayVersion(current, expected, desired) {
  if (!desired) return null;
  const note = clone(desired);
  if (current && expected) {
    for (const key of cosmeticKeys(current)) {
      if (!same(current[key],expected[key])) copyField(note,current,key);
    }
  }
  return note;
}

function crossedBatches(history, direction) {
  if (direction !== 'undo' && direction !== 'redo') throw new Error('未知的 AI 历史操作。');
  const undo = direction === 'undo';
  const batch = history.batches[undo ? history.cursor - 1 : history.cursor];
  const {full,suppressed} = timeline(history);
  if (!batch) return {batches:[],cursor:full.cursor};
  if (!suppressed.size) return {batches:[batch],cursor:full.cursor + (undo ? -1 : 1)};
  const batchIndex = full.batches.findIndex(entry => entry.id === batch.id);
  const cursor = undo ? batchIndex : batchIndex + 1;
  const batches = undo ? full.batches.slice(cursor,full.cursor).reverse() : full.batches.slice(full.cursor,cursor);
  return {batches,cursor};
}

export function aiStepTouches(history, direction, id) {
  return crossedBatches(history,direction).batches.some(batch => batch.changes.some(change => change.id === id));
}

// Apply only eligible changes to the reader's actual order. A human version
// can occupy a row while its AI version is absent, or hide an AI row entirely.
function visibleAfterStep(notes, logical, suppressed) {
  const updated = new Map(logical.map(note => [note.id,note]));
  const visible = notes.flatMap(note => {
    if (suppressed.has(note.id)) return [note];
    return updated.has(note.id) ? [updated.get(note.id)] : [];
  });
  return insertMissing(visible,logical,note => !suppressed.has(note.id) && note);
}

export function stepAiHistory(notes, history, direction) {
  history ??= emptyAiHistory();
  const {batches,cursor} = crossedBatches(history,direction);
  const result = {notes, aiHistory:history, applied:[], conflicts:[], skipped:[], maskedChanges:[]};
  if (!batches.length) return result;
  const {full,suppressed} = timeline(history);
  const undo = direction === 'undo', moved = new Set();
  const working = suppressed.size ? replaceRecords(notes,suppressed) : [...notes];
  for (const batch of batches) {
    for (const change of (undo ? [...batch.changes].reverse() : batch.changes)) {
      const index = working.findIndex(note => note.id === change.id), current = working[index];
      const expected = undo ? change.after : change.before, desired = undo ? change.before : change.after;
      if (!suppressed.has(change.id) &&
          (expected ? current?.ai !== true || !same(content(current),content(expected)) : current !== undefined)) {
        result.skipped.push(change.id);
        continue;
      }
      if (desired) working.splice(index < 0 ? Math.min(change.index,working.length) : index, index < 0 ? 0 : 1,
        replayVersion(current,expected,desired));
      else if (index >= 0) working.splice(index,1);
      if (suppressed.has(change.id)) moved.add(change.id);
      else result.applied.push(change.id);
    }
  }
  const crossed=history.batches[undo?history.cursor-1:history.cursor];
  result.aiHistory = {cursor:history.cursor + (undo ? -1 : 1), batches:history.batches,audit:stepVersion(history,crossed,undo)};
  result.notes = suppressed.size ? visibleAfterStep(notes,working,suppressed) : working;
  if (!suppressed.size) return result;
  const parked = new Map(suppressed);
  for (const id of moved) parked.set(id,{...parked.get(id),note:null});
  working.forEach((note,index) => {
    const stored = parked.get(note.id);
    if (stored && (stored.note !== note || stored.index !== index)) parked.set(note.id,{...stored,note,index});
  });
  for (const id of moved) {
    const before = suppressed.get(id).note, {note:after,index} = parked.get(id);
    if (!same(before,after)) result.maskedChanges.push({id,before,after,index});
  }
  timelines.set(result.aiHistory,{full:{cursor,batches:full.batches},suppressed:parked});
  return result;
}

function updateHistoricalCosmetics(full, updates) {
  if (!updates.size) return full;
  const batches = full.batches.map(batch => {
    if (!batch.changes.some(change => updates.has(change.id))) return batch;
    const changes = batch.changes.map(change => {
      const update = updates.get(change.id);
      if (!update) return change;
      const updated = {...change};
      for (const side of ['before','after']) {
        if (!change[side]) continue;
        updated[side] = {...change[side]};
        for (const key of update.keys) copyField(updated[side],update.note,key);
        if (update.translation && updated[side].rects) updated[side].rects=translatedVersion(updated[side].rects,update);
      }
      return updated;
    });
    return {...batch,changes};
  });
  return {cursor:full.cursor,batches};
}

// A human addition with an inherited flag is a human note. If its ID was
// already on the timeline, preserve the actual (possibly absent) AI version.
function versionsAtCursor(full, ids) {
  const versions = new Map();
  if (!ids.size) return versions;
  full.batches.forEach((batch,i) => {
    for (const change of batch.changes) {
      if (ids.has(change.id) && (i < full.cursor || !versions.has(change.id))) {
        versions.set(change.id,{note:i < full.cursor ? change.after : change.before,index:change.index});
      }
    }
  });
  return versions;
}

// Normal edits detect an adoption from the actual before/after content. A
// human undo/redo explicitly supplies the crossed ownership boundary. An AI
// undo can make an adopted object absent on either side of that human step.
export function reconcileHumanChanges(before, after, history, ownership) {
  history ??= emptyAiHistory();
  const {full,suppressed} = timeline(history);
  const prior = new Map(before.map((note,index) => [note.id,{note,index}]));
  const current = new Map(after.map(note => [note.id,note]));
  const adopted = new Set(ownership?.adopt), restore = new Set(ownership?.restore);
  const cosmetic = new Map();
  for (const note of before) {
    if (!note.ai || suppressed.has(note.id) || adopted.has(note.id) || restore.has(note.id)) continue;
    const next = current.get(note.id);
    if(next===note)continue;
    const translation = next?.ai && regionTranslation(note,next);
    const comparable = translation ? {...next,rects:note.rects} : next;
    if (!next?.ai || !same(content(note),content(comparable))) {
      if (!ownership) adopted.add(note.id);
      continue;
    }
    const keys = cosmeticKeys(note).filter(key => !same(note[key],next[key]));
    if (keys.length || translation) cosmetic.set(note.id,{note:next,keys,translation});
  }
  if (!ownership) {
    for (const note of after) {
      if (note.ai && !prior.get(note.id)?.note.ai && !suppressed.has(note.id)) adopted.add(note.id);
    }
  }
  if(adopted.size){
    // An acquired relationship must remain valid when the independent AI cursor
    // moves. Keep its two endpoints together, including a hidden caption alias.
    for (const note of after) {
      const link=note.positionLinkId;
      if(link && (adopted.has(note.id)||adopted.has(link))){
        if(current.get(link)?.ai)adopted.add(link);
        if(note.ai)adopted.add(note.id);
      }
      if(adopted.has(note.id)&&note.cardOrigin?.id)adopted.add(note.cardOrigin.id);
    }
  }
  for(const id of restore){
    const alias=current.get(id)?.cardOrigin?.id || suppressed.get(id)?.origin?.cardOrigin?.id;
    if(alias && suppressed.has(alias) && !current.has(alias))restore.add(alias);
  }

  const parked = adopted.size || restore.size ? new Map(suppressed) : suppressed;
  const logical = (adopted.size || restore.size) && suppressed.size ? replaceRecords(before,suppressed) : null;
  const slots = logical && adopted.size ? new Map(logical.map((note,i) => [note.id,i])) : null;
  const missing = new Set([...adopted].filter(id => !parked.has(id) && !prior.get(id)?.note.ai));
  const historical = versionsAtCursor(full,missing);
  for (const id of adopted) {
    if (parked.has(id)) continue;
    const previous = prior.get(id);
    const version = previous?.note.ai ? previous : historical.get(id);
    if (!version && !ownership) continue;
    const note = version?.note ? clone(version.note) : null;
    parked.set(id,{note,index:slots?.get(id) ?? version?.index ?? 0,origin:note});
  }

  const restored = new Map();
  for (const id of restore) {
    const version = parked.get(id);
    if (!version) continue;
    parked.delete(id);
    const note = version.note && clone(version.note), target = current.get(id);
    if (note && version.origin && target?.ai) {
      // Historical human snapshots can have their own color, size or position.
      // A target still carrying the pre-adoption color must follow an AI color
      // change made by moving the independent AI cursor in the meantime.
      const keys = cosmeticKeys(note).filter(key =>
        !same(target[key],version.origin[key]) && !same(target[key],note[key]));
      for (const key of keys) copyField(note,target,key);
      if (keys.length) cosmetic.set(id,{note,keys});
    }
    restored.set(id,{note,index:version.index});
  }

  let notes = after;
  if (after.some(note => note.ai && (adopted.has(note.id) || parked.has(note.id)))) {
    notes = after.map(note => {
      if (!note.ai || (!adopted.has(note.id) && !parked.has(note.id))) return note;
      const human = {...note};
      delete human.ai;
      return human;
    });
  }
  notes = replaceRecords(notes,restored,logical);
  const changed = adopted.size || restore.size || cosmetic.size;
  let aiHistory = changed ? projectHistory(updateHistoricalCosmetics(full,cosmetic),parked) : history;
  if(changed){
    const ordinary=new Map();
    for(const id of adopted){const note=current.get(id);if(note)ordinary.set(id,note);}
    const audit=adopted.size||restore.size?recordAdoptions(history,ordinary,restore,parked):history.audit;
    if(audit && aiHistory.audit!==audit){
      // A human undo can return the original full object. Never mutate an old snapshot.
      const projected={...aiHistory,audit}, live=timelines.get(aiHistory);
      if(live)timelines.set(projected,live);
      aiHistory=projected;
    }
  }
  return {notes,aiHistory,adopted:[...adopted]};
}
