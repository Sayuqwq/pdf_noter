// Use the same projection when collecting hits and when finding their DOM
// ranges. Inline formatting does not interrupt a word; blocks and cells do.
const blocks=new Set('p div h1 h2 h3 h4 h5 h6 li ul ol pre blockquote tr td th hr br'.split(' '));

export function projectSearchText(root,withRanges=false) {
  let text='',space=false;
  const runs=[];
  function visit(node) {
    if(node.nodeType===3){
      for(const match of node.data.matchAll(/\s+|\S+/gu)){
        if(/^\s/u.test(match[0])){space=true;continue;}
        if(space&&text)text+=' ';
        space=false;
        if(withRanges)runs.push({start:text.length,end:text.length+match[0].length,node,offset:match.index});
        text+=match[0];
      }
      return;
    }
    if(node.nodeType!==1||node.hidden||node.matches('style,script,svg,iframe,canvas,.leafnote-flowchart,pre[data-leafnote-flowchart="true"]'))return;
    const block=blocks.has(node.localName)||node.classList.contains('position-link-description');
    if(block)space=true;
    for(const child of node.childNodes)visit(child);
    if(block)space=true;
  }
  visit(root);
  function findRun(index){
    let lo=0,hi=runs.length;
    while(lo<hi){const mid=(lo+hi)>>>1;if(runs[mid].end<=index)lo=mid+1;else hi=mid;}
    return runs[lo];
  }
  return {text,range(start,end){
    const a=findRun(start),b=findRun(end-1);
    if(!a||!b||a.start>start||b.start>=end)return null;
    const range=root.ownerDocument.createRange();
    range.setStart(a.node,a.offset+start-a.start);range.setEnd(b.node,b.offset+end-b.start);
    return range;
  }};
}

export const normalizeSearchText=text=>text.replace(/\s+/gu,' ').trim();
