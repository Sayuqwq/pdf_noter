/** Object references are local to a document. Part identifies the particular
 * surface of a compound annotation (its source mark, caption or image). */
export const isObjectTarget = target => target?.kind === 'object';
const cardId = note => note.cardAnchorId || note.cardOrigin?.id || note.id;

function ownsPart(note, part) {
  switch (part) {
    case 'card': return note.type !== 'link' && !note.positionLinkId && Boolean(note.comment || note.commentHtml || note.commentSource);
    case 'link': return note.type === 'link';
    case 'image': return note.type === 'image';
    case 'source': return note.type === 'highlight' || note.type === 'region' || (note.type === 'ink' && !note.inkOnly);
    default: return false;
  }
}

export function createObjectTarget(note, part) {
  if (!note || !ownsPart(note, part)) return null;
  return {kind:'object', id:part === 'card' ? cardId(note) : note.id, part};
}

export function resolveObjectTarget(notes, target) {
  if (!isObjectTarget(target)) return null;
  const note = notes.find(n => (target.part === 'card' ? cardId(n) : n.id) === target.id && ownsPart(n, target.part));
  return note && ownsPart(note, target.part) ? {note, part:target.part} : null;
}

export function indexObjectTargets(notes) {
  const records = new Map(), captions = new Map();
  for (const note of notes) {
    records.set(note.id, note);
    if (ownsPart(note, 'card')) captions.set(cardId(note), note);
  }
  return target => {
    const note = (target.part === 'card' ? captions : records).get(target.id);
    return note && ownsPart(note, target.part) ? {note, part:target.part} : null;
  };
}

const names = {card:'批注框', source:'原文标记', image:'图片', link:'链接'};
export function objectTargetLabel(resolved, placementPage) {
  if (!resolved) return {title:'目标不可用', pageIndex:null};
  const {note, part} = resolved;
  const text = part === 'card' ? note.comment : part === 'source' ? note.quote : part === 'link' ? note.description : note.quote || note.alt;
  const snippet = (text || '').trim().split(/\r?\n/u)[0].replace(/\s+/gu, ' ').slice(0, 80);
  const pageIndex = placementPage?.(note, part) ?? (part === 'card' ? note.cardPageIndex ?? note.pageIndex : note.pageIndex);
  return {title:snippet ? names[part] + ' · ' + snippet : names[part], pageIndex};
}

/** Only deliberate link activations enter this bounded trail. */
export function recordObjectHop(trail, sourceId, landingLinkId) {
  if (trail.at(-1) !== sourceId) trail.splice(0, trail.length, sourceId);
  if (!landingLinkId) { trail.length = 0; return 0; }
  const visited = trail.lastIndexOf(landingLinkId);
  const loop = visited < 0 ? 0 : trail.length - visited;
  trail.push(landingLinkId);
  if (trail.length > 16) trail.shift();
  return loop;
}
