import {wordsForRect} from './highlight-range.js';

// Prefer native reading order for multi-column and rotated text. Old marks
// without a matching word still have their first rotated-page rectangle.
export function adjacentHighlight(notes,current,step,wordsForPage) {
  const pages=new Map();
  for(const note of notes){
    if(note.type!=='highlight'||!note.rects?.length)continue;
    if(!pages.has(note.pageIndex))pages.set(note.pageIndex,[]);
    pages.get(note.pageIndex).push(note);
  }
  function ordered(page){
    const group=pages.get(page);
    if(group.length<2)return group;
    const words=wordsForPage(page);
    const ranked=group.map(note=>{
      const rect=note.rects[0],index=words?.length?wordsForRect(rect,words)[0]:undefined;
      return {note,rect,word:words?.[index]};
    });
    // Use one ordering for the whole page so an unmatched legacy mark cannot
    // make the comparator non-transitive.
    const native=ranked.every(row=>row.word);
    return ranked.sort((a,b)=>(native&&(a.word.block-b.word.block||a.word.line-b.word.line||a.word.word-b.word.word))||
      a.rect[1]-b.rect[1]||a.rect[0]-b.rect[0]).map(row=>row.note);
  }
  if(!pages.has(current.pageIndex))return null;
  const here=ordered(current.pageIndex),pos=here.indexOf(current);
  if(pos<0)return null;
  if(here[pos+step])return here[pos+step];
  const indices=[...pages.keys()].sort((a,b)=>a-b),next=indices[indices.indexOf(current.pageIndex)+step];
  return next===undefined?null:ordered(next).at(step>0?0:-1);
}
