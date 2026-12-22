// Annotation snapshots contain JSON metadata and asset IDs, never asset bytes.
const clone = (value) => JSON.parse(JSON.stringify(value));

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    const result = {};
    for (const key of Object.keys(value).sort()) {
      if (key !== 'updatedAt' && key !== 'createdAt') {
        result[key] = canonicalize(value[key]);
      }
    }
    return result;
  }
  return value;
}

export function semanticSnapshot(notes) {
  return JSON.stringify(canonicalize(notes));
}

// Merge just the externally changed fields. Each human snapshot keeps its own
// earlier/later values for fields the human edited (e.g. card width or color).
function externalFields(prior, next, historical) {
  const output = {...historical};
  for (const key of new Set([...Object.keys(prior), ...Object.keys(next)])) {
    if (JSON.stringify(prior[key]) !== JSON.stringify(historical[key])) continue;
    if (!Object.hasOwn(next,key)) delete output[key];
    else output[key] = next[key];
  }
  return output;
}

export function createDocumentHistory(initial = [], limit = 120) {
  if (!Number.isInteger(limit) || limit < 0) {
    throw new RangeError('History limit must be a non-negative integer');
  }
  let snapshots;
  let hidden;
  // A deletion can transfer ownership even though the snapshot has no note.
  // Share the same set across ordinary edits until ownership actually changes.
  let detached;
  let index;
  let tipGroup = null;

  function reset(notes) {
    snapshots = [clone(notes)];
    hidden = [new Map()];
    detached = [new Set()];
    index = 0;
    tipGroup = null;
  }

  // Live records can be edited in place. Compare their serialized values before
  // sharing any history-owned record, and never store the caller's object.
  function capture(notes, replacedFrom) {
    const prior = snapshots[index];
    let changed = prior.length !== notes.length;
    // In a replacement-only transaction the caller leaves every old object
    // intact. A deletion shifts all subsequent indices, so match the unchanged
    // live objects to their history-owned copies before processing the delta.
    const unchanged = replacedFrom?.length===prior.length ? new Map() : null;
    if(unchanged)for(let i=0;i<prior.length;i++){
      if(prior[i].id===replacedFrom[i].id)unchanged.set(replacedFrom[i],prior[i]);
    }
    const records = notes.map((note, i) => {
      const previous=unchanged?.get(note);
      if(previous&&previous.ai===note.ai){
        if(previous!==prior[i])changed=true;
        return previous;
      }
      const stored = prior[i], json = JSON.stringify(note);
      if (stored && JSON.stringify(stored) === json) return stored;
      if (!changed && semanticSnapshot(note) !== semanticSnapshot(stored)) changed = true;
      return JSON.parse(json);
    });
    return {records, changed};
  }

  function move(target, onHiddenCosmetics, onOwnership) {
    tipGroup = null;
    if (target < 0 || target >= snapshots.length) return null;
    if (onHiddenCosmetics) {
      // If AI temporarily removed the object, its visible arrays are empty.
      // Report the human step's cosmetics so even a save/reopen before AI
      // redo restores the color/size at the new human history position.
      const from = hidden[index], to = hidden[target], before = [], after = [];
      for (const id of new Set([...from.keys(), ...to.keys()])) {
        const prior = (from.get(id) || to.get(id)).prior;
        const old = from.get(id)?.previous || prior, next = to.get(id)?.previous || prior;
        if (old.ai && next.ai && old !== next) { before.push(old); after.push(next); }
      }
      if (before.length) onHiddenCosmetics(before,after);
    }
    let notes = clone(snapshots[target]);
    if (onOwnership) {
      const from = detached[index], to = detached[target];
      const adopt = [...to].filter(id => !from.has(id));
      const restore = [...from].filter(id => !to.has(id));
      const resolved = onOwnership(notes, {adopt,restore});
      if (resolved !== notes) { notes = resolved; snapshots[target] = clone(notes); }
    }
    index = target;
    return notes;
  }

  reset(initial);
  return {
    reset,
    current() { return clone(snapshots[index]); },
    get hasAi() { return snapshots[index].some(note=>note.ai); },
    updateCardLayout(update) {
      snapshots = snapshots.map(step => step.map(update));
      for (const removed of hidden) for (const item of removed.values()) {
        item.prior = update(item.prior);
        item.previous = update(item.previous);
      }
    },
    replaceAiBaseline(notes, history) {
      // A draft carries its own authoritative AI timeline, including objects
      // currently undone. Older human edits may only affect independent IDs.
      const managed = new Set(history.batches.flatMap(batch=>batch.changes.map(change=>change.id)));
      const incoming = notes.flatMap((note,i)=>note.ai ? [{note:clone(note),i}] : []);
      for (const {note} of incoming) managed.add(note.id);
      const rebased = [], oldIndex = index;
      let lastKey;
      snapshots.forEach((snapshot,step)=>{
        const human = snapshot.filter(note=>!note.ai && !managed.has(note.id));
        for (const {note,i} of incoming) human.splice(Math.min(i,human.length),0,note);
        const key = semanticSnapshot(human);
        if (key !== lastKey) rebased.push(human);
        lastKey = key;
        if (step === oldIndex) index = rebased.length-1;
      });
      snapshots = rebased;
      const empty = new Set();
      detached = snapshots.map(()=>empty);
      hidden = snapshots.map(()=>new Map());
      tipGroup = null;
    },
    acceptExternal(before, after, maskedChanges = []) {
      const oldById = new Map(before.map(note => [note.id,note]));
      const newById = new Map(after.map((note,i) => [note.id,{note,i}]));
      const changes = new Map();
      for (const [id,prior] of oldById) {
        const next = newById.get(id)?.note;
        if (prior !== next && semanticSnapshot(prior) !== semanticSnapshot(next)) {
          changes.set(id,{prior:clone(prior),next:next && clone(next)});
        }
      }
      const additions = [];
      for (const [id,{note:next,i}] of newById) {
        if (!oldById.has(id)) additions.push({id,next:clone(next),i});
      }
      // The live user version can hide a change that belongs in earlier
      // AI-owned snapshots. Its own human snapshots must stay intact.
      for (const {id,before:prior,after:next,index:i} of maskedChanges) {
        if (prior) changes.set(id,{prior:clone(prior),next:next && clone(next)});
        else if (next) additions.push({id,next:clone(next),i});
      }
      if (!changes.size && !additions.length) return;
      tipGroup = null;
      const keepSlots = maskedChanges.length > 0 || detached.some(mask=>mask.size);
      const restored = new Map();
      // An unchanged record may appear in all 121 human snapshots. Compare
      // and merge its fields just once for this external batch.
      const mergedFields = new WeakMap(), differentFromPrior = new WeakMap();
      function merge(prior, next, historical) {
        if (!mergedFields.has(historical)) mergedFields.set(historical,externalFields(prior,next,historical));
        return mergedFields.get(historical);
      }
      function differs(previous,change) {
        if (!differentFromPrior.has(previous)) {
          change.priorKey ??= semanticSnapshot(change.prior);
          differentFromPrior.set(previous,semanticSnapshot(previous) !== change.priorKey);
        }
        return differentFromPrior.get(previous);
      }
      if (additions.length && hidden.some(removed => removed.size)) {
        for (const {id} of additions) {
          const variant = hidden.find(removed => removed.has(id))?.get(id);
          if (variant) restored.set(id,{
            original:variant.prior, active:hidden[index].get(id)?.previous || variant.prior
          });
        }
      }
      snapshots.forEach((snapshot, step) => {
        // Immutable, history-owned copies can be shared by all past snapshots.
        // A single pass over a snapshot handles an entire external batch.
        const kept = [], alreadyPresent = new Set();
        for (let slot=0;slot<snapshot.length;slot++) {
          const previous = snapshot[slot];
          const change = changes.get(previous.id);
          if (!change || detached[step].has(previous.id)) kept.push(previous);
          else if (change.next) kept.push(merge(change.prior,change.next,previous));
          else if (keepSlots || differs(previous,change)) {
            hidden[step].set(previous.id,{prior:change.prior,previous,slot});
          }
          if (additions.length) alreadyPresent.add(previous.id);
        }
        if (!additions.length) { snapshots[step] = kept; return; }
        const merged = [];
        let sourceIndex = 0;
        // Each user snapshot may contain different intervening human notes.
        // Restore this snapshot's original order when AI replays a deletion.
        const ordered = hidden[step].size || maskedChanges.length
          ? additions.map(add=>({...add,i:hidden[step].get(add.id)?.slot ?? add.i})).sort((a,b)=>a.i-b.i)
          : additions;
        for (const {id,next,i} of ordered) {
          if (alreadyPresent.has(id) || detached[step].has(id)) continue;
          while (sourceIndex < kept.length && merged.length < i) merged.push(kept[sourceIndex++]);
          const variants = restored.get(id);
          merged.push(variants ? merge(variants.active,next,hidden[step].get(id)?.previous || variants.original) : next);
          hidden[step].delete(id);
        }
        while (sourceIndex < kept.length) merged.push(kept[sourceIndex++]);
        snapshots[step] = merged;
      });
    },
    commit(notes, group = null, detachedIds = detached[index], onExpire, replacedFrom) {
      const prior = detached[index];
      let mask = detachedIds === prior ? prior : new Set(detachedIds);
      if (mask.size === prior.size && [...mask].every(id=>prior.has(id))) mask = prior;
      const {records,changed} = capture(notes,replacedFrom);
      if (mask === prior && !changed) return false;
      // A migration may resolve another notebook to the same PDF later. Fold
      // consecutive deliveries from that job into its single document step.
      if (group != null && group === tipGroup && index > 0 && index === snapshots.length - 1) {
        snapshots[index] = records;
        detached[index] = mask;
        return true;
      }
      const branched = index < snapshots.length - 1;
      snapshots.splice(index + 1);
      hidden.splice(index + 1);
      detached.splice(index + 1);
      snapshots.push(records);
      hidden.push(new Map(hidden[index]));
      detached.push(mask);
      const evicted = snapshots.length > limit + 1;
      if (evicted) { snapshots.shift(); hidden.shift(); detached.shift(); }
      index = snapshots.length - 1;
      tipGroup = group;
      if ((branched || evicted) && onExpire && detached[0].size) {
        const masks = [...new Set(detached)];
        const expired = onExpire([...detached[0]].filter(id=>masks.every(mask=>mask.has(id))));
        if (expired.size) {
          const compact = new Map();
          for (const mask of masks) compact.set(mask,new Set([...mask].filter(id=>!expired.has(id))));
          detached = detached.map(mask=>compact.get(mask));
          for (const removed of hidden) for (const id of expired) removed.delete(id);
        }
      }
      return true;
    },
    undo(onHiddenCosmetics, onOwnership) {
      return move(index - 1, onHiddenCosmetics, onOwnership);
    },
    redo(onHiddenCosmetics, onOwnership) {
      return move(index + 1, onHiddenCosmetics, onOwnership);
    },
    get canUndo() { return index > 0; },
    get canRedo() { return index < snapshots.length - 1; },
  };
}
