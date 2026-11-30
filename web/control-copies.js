import {createObjectTarget, isObjectTarget} from './object-targets.js';

// Capture just the visible control. A compound PDF mark and its caption have
// separate identities even though they can live in the same record.
export function snapshotControl(note, part) {
  const original = createObjectTarget(note, part);
  if (!original || !['card','image','link'].includes(part)) return null;
  let data;
  if (part === 'card') {
    data = {type:'text', quote:note.cardOrigin?.quote ?? note.quote ?? ''};
    for (const key of ['comment','commentHtml','commentSource','color','style','textColor','cardSize'])
      if (note[key] !== undefined) data[key] = note[key];
  } else if (part === 'image') {
    data = {type:'image', assetId:note.assetId, quote:note.quote || '', rects:note.rects, surface:note.surface || 'pdf'};
    if (note.svgAssetId) data.svgAssetId = note.svgAssetId;
  } else {
    data = {type:'link', description:note.description || '', target:note.target, cardSize:note.cardSize};
  }
  return {original, data:structuredClone(data)};
}

export function cloneControls(snapshot, destinationId, place, newId = () => crypto.randomUUID()) {
  if (snapshot.docId !== destinationId && snapshot.items.some(item => item.data.type === 'link'))
    throw new Error('链接只能在原 PDF 内复制。请只选择批注框或图片后跨 PDF 粘贴。');
  const replacements = new Map(), now = new Date().toISOString();
  const key = target => target.part + '/' + target.id;
  const copies = snapshot.items.map((item,index) => {
    const copy = {...structuredClone(item.data), ...place(item,index), id:newId(), createdAt:now, updatedAt:now};
    replacements.set(key(item.original), createObjectTarget(copy,item.original.part));
    return copy;
  });
  for (const copy of copies) if (isObjectTarget(copy.target)) {
    const target = replacements.get(key(copy.target));
    if (target) copy.target = target;
  }
  return copies;
}
