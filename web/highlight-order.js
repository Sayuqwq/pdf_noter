import {wordsForRect} from './highlight-range.js';

// Prefer native reading order for multi-column and rotated text. Old marks
// without a matching word still have their first rotated-page rectangle.
export function adjacentHighlight(notes,current,step,wordsForPage,include=()=>true) {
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
  for(let i=pos+step;i>=0&&i<here.length;i+=step)if(include(here[i]))return here[i];
  const indices=[...pages.keys()].sort((a,b)=>a-b);
  for(let p=indices.indexOf(current.pageIndex)+step;p>=0&&p<indices.length;p+=step){
    const candidates=ordered(indices[p]);
    const first=step>0?candidates.find(include):candidates.findLast(include);
    if(first)return first;
  }
  return null;
}
