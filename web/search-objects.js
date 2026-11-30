import {createObjectTarget,indexObjectTargets} from './object-targets.js';
import {cardPlacementPage} from './board-geometry.js';
import {normalizeSearchText,projectSearchText} from './search-object-text.js';

function cardText(note) {
  if (!note.commentHtml && !note.legacy?.tip) return normalizeSearchText(note.comment||'');
  const probe=document.createElement('div');
  globalThis.LeafRichText.render(probe,note);
  return projectSearchText(probe).text;
}

// Keep the tab's unsaved text in the reader. Only sorted page/height pairs go
// to the search worker so its cancellation checkpoints include every category.
export function searchObjects(session, reader, criteria, linkTitle) {
  if (!criteria.cards && !criteria.links) return [];
  const candidates = [];
  for (const note of session.notes) {
    const link = note.type === 'link';
    if (link ? !criteria.links : !criteria.cards) continue;
    const part = link ? 'link' : 'card';
    const target = createObjectTarget(note,part);
    if (!target) continue;
    const pageIndex = cardPlacementPage(reader, note);
    if (pageIndex < criteria.startPage || pageIndex > criteria.endPage) continue;
    const ref = note.cardPageIndex ?? note.pageIndex;
    const page = reader.pages[pageIndex]?.layoutBox, base = reader.pages[ref]?.layoutBox;
    const y = page && base ? (base.top + (note.position?.y || 0) * reader.getPageScale(ref) - page.top) / page.height : 0;
    candidates.push({note, part, target, pageIndex, y});
  }
  candidates.sort((a,b) => a.pageIndex - b.pageIndex || a.y - b.y);
  const escaped = criteria.query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, ' ');
  const pattern = new RegExp(escaped,criteria.caseSensitive ? 'gu' : 'giu');
  const segmenters = new Map();
  const lookup=criteria.links ? indexObjectTargets(session.notes) : null;
  const hits = [];
  for (const {note,part,target,pageIndex,y} of candidates) {
    const title=part==='link'?normalizeSearchText(linkTitle(note,lookup)):'';
    const description=part==='link'?normalizeSearchText(note.description||''):'';
    const text=part==='link'?[title,description].filter(Boolean).join(' '):cardText(note);
    pattern.lastIndex = 0;
    let match, boundaries;
    while ((match = pattern.exec(text))) {
      const start = match.index, end = pattern.lastIndex;
      if (criteria.wholeWord) {
        if (!boundaries) {
          const locale = /[\u3040-\u30ff]/.test(text) ? 'ja' : 'und';
          if (!segmenters.has(locale)) segmenters.set(locale,new Intl.Segmenter(locale,{granularity:'word'}));
          boundaries = new Set([text.length]);
          for (const word of segmenters.get(locale).segment(text)) boundaries.add(word.index);
        }
        if (!boundaries.has(start) || !boundaries.has(end)) continue;
      }
      let field=part==='link'?'lines':'body',fieldText=text,offset=0;
      if(part==='link'&&end<=title.length){field='title';fieldText=title;}
      else if(part==='link'&&start>=(title?title.length+1:0)){
        field='description';fieldText=description;offset=title?title.length+1:0;
      }
      hits.push({pageIndex,y,rects:[],noteId:note.id,target,field,start:start-offset,end:end-offset,fieldText,
        text:text.slice(Math.max(0,start-32),end+48)});
      // The service publishes at most 5000 rows. One extra detects truncation.
      if (hits.length === 5001) return hits;
    }
  }
  return hits;
}
