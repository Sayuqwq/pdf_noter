import {createObjectTarget} from './object-targets.js';
import {cardPlacementPage} from './board-geometry.js';
import {normalizeSearchText,projectSearchText} from './search-object-text.js';

export function objectText(note,part) {
  if(part==='link')return normalizeSearchText(note.description||'');
  if(!note.commentHtml&&!note.legacy?.tip&&!(note.comment||'').includes('%%'))return normalizeSearchText(note.comment||'');
  const probe=document.createElement('div');
  globalThis.LeafRichText.render(probe,note);
  return projectSearchText(probe).text;
}

export function searchCandidates(session,reader,criteria){
  const candidates=[];
  for(const note of session.notes){
    const part=note.type==='link'?'link':'card';
    if(note.type==='image'||(part==='link'?!criteria.links:!criteria.cards))continue;
    const target=createObjectTarget(note,part);
    if(!target)continue;
    const pageIndex=cardPlacementPage(reader,note);
    if(pageIndex<criteria.startPage||pageIndex>criteria.endPage)continue;
    const ref=note.cardPageIndex??note.pageIndex;
    const page=reader.pages[pageIndex]?.layoutBox,base=reader.pages[ref]?.layoutBox;
    const y=page&&base?(base.top+(note.position?.y||0)*reader.getPageScale(ref)-page.top)/page.height:0;
    candidates.push({note,part,target,pageIndex,y});
  }
  return candidates.sort((a,b)=>a.pageIndex-b.pageIndex||a.y-b.y);
}

export function createTextMatcher(criteria){
  const {query}=criteria,words=query.match(/\S+/gu);
  const leading=query.length-query.trimStart().length,trailing=query.length-query.trimEnd().length;
  const expression=words?' '.repeat(leading)+words.map(word=>word.replace(/[.*+?^$(){}|[\]\\]/g,'\\$&')).join('\\s+')+' '.repeat(trailing):' '.repeat(query.length);
  const pattern=new RegExp(expression,criteria.caseSensitive?'gu':'giu'),segmenters=new Map();
  return function* find(text){
    if(!query)return;
    let boundaries;
    for(const match of text.matchAll(pattern)){
      const start=match.index,end=start+match[0].length;
      if(criteria.wholeWord&&words){
        if(!boundaries){
          const locale=/[\u3040-\u30ff]/.test(text)?'ja':'und';
          if(!segmenters.has(locale))segmenters.set(locale,new Intl.Segmenter(locale,{granularity:'word'}));
          boundaries=new Set([text.length]);
          for(const word of segmenters.get(locale).segment(text))boundaries.add(word.index);
        }
        if(!boundaries.has(start+leading)||!boundaries.has(end-trailing))continue;
      }
      yield {start,end};
    }
  };
}

export function* objectMatches(candidate,find){
  const {note,part,target,pageIndex,y}=candidate,fieldText=objectText(note,part);
  for(const {start,end} of find(fieldText)){
    yield {pageIndex,y,rects:[],noteId:note.id,target,field:part==='link'?'description':'body',start,end,fieldText,
      text:fieldText.slice(Math.max(0,start-32),end+48)};
  }
}

// Only page/height pairs go to the search worker. Its result display limit
// does not apply to the transaction that replaces all matching objects.
export function searchObjects(session,reader,criteria){
  if(!criteria.cards&&!criteria.links)return [];
  const find=createTextMatcher(criteria),hits=[];
  for(const candidate of searchCandidates(session,reader,criteria)){
    for(const hit of objectMatches(candidate,find)){
      hits.push(hit);
      if(hits.length===5001)return hits;
    }
  }
  return hits;
}
