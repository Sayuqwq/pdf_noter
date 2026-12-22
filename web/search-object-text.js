// Use the same projection when collecting hits and when finding their DOM
// ranges. Inline formatting does not interrupt a word; blocks and cells do.
export const searchBlocks=new Set('p div h1 h2 h3 h4 h5 h6 li ul ol pre blockquote tr td th hr br'.split(' '));

// Keep UTF-16 offsets for real spaces, including those next to formatting.
// A virtual newline can join a phrase across blocks but cannot satisfy padding.
export const normalizeSearchText=text=>text.replace(/[^\S\n]/gu,c=>c==='\r'?'\n':' ');

export function createSearchProjection(withRanges){
  let boundary=false;
  return {
    text:'',runs:[],
    breakBlock(){boundary=true;},
    append(node,lo,hi,block=0){
      if(hi<=lo)return;
      const piece=normalizeSearchText(node.data.slice(lo,hi));
      if(boundary&&this.text&&!this.text.endsWith('\n')&&!piece.startsWith('\n'))this.text+='\n';
      boundary=false;
      const start=this.text.length;
      this.text+=piece;
      if(withRanges)this.runs.push({start,end:this.text.length,node,lo,hi,block});
    }
  };
}

export function projectSearchText(root,withRanges=false) {
  const projection=createSearchProjection(withRanges);
  function visit(node) {
    if(node.nodeType===3){
      projection.append(node,0,node.length);
      return;
    }
    if(node.nodeType!==1||node.hidden||node.matches('style,script,svg,iframe,canvas,.leafnote-flowchart,pre[data-leafnote-flowchart="true"]'))return;
    const block=searchBlocks.has(node.localName)||node.classList.contains('position-link-description');
    if(block)projection.breakBlock();
    for(const child of node.childNodes)visit(child);
    if(block)projection.breakBlock();
  }
  visit(root);
  const {text,runs}=projection;
  function findRun(index){
    let lo=0,hi=runs.length;
    while(lo<hi){const mid=(lo+hi)>>>1;if(runs[mid].end<=index)lo=mid+1;else hi=mid;}
    return runs[lo];
  }
  return {text,range(start,end){
    const a=findRun(start),b=findRun(end-1);
    if(!a||!b||a.start>start||b.start>=end)return null;
    const range=root.ownerDocument.createRange();
    range.setStart(a.node,a.lo+start-a.start);range.setEnd(b.node,b.lo+end-b.start);
    return range;
  }};
}
