import {readingPointer,readingBounds} from './view-rotation.js';
import {snapshotControl, cloneControls} from './control-copies.js';

const MIME='application/x-pdf-noter-controls';
const webMime='web '+MIME;
const clamp=(value,low,high)=>Math.max(low,Math.min(value,high));
const controlSelector='.note-card,.position-link,.image-object';

export function createControlClipboard({workspace,reader,getSession,group,nodeFor,canEdit,commit,copyImage,toast}) {
  let saved=null, published=null, pending=null, writing=Promise.resolve(), pointer=null;
  const unit=()=>workspace.ratio()*workspace.canvasScale;
  const display=()=>unit()*reader.scale;
  workspace.viewport.addEventListener('pointermove',event=>{pointer={clientX:readingPointer(event).clientX,clientY:readingPointer(event).clientY};},{passive:true});
  workspace.viewport.addEventListener('pointerleave',()=>{pointer=null;});
  function selection(target=null) {
    if(!canEdit())return [];
    const session=getSession();
    const member=target?.closest(controlSelector), multi=group()?.members || [];
    if(multi.length && (!target || multi.some(item=>item.node===member) || target.closest('.board-selection-box')))return multi;
    const id=member ? member.dataset.noteId || member.dataset.id : target ? null : session.selected;
    const part=member ? member.matches('.note-card')?'card':member.matches('.position-link')?'link':'image' : session.selectedPart;
    if(!id||!['card','link','image'].includes(part))return [];
    const note=session.notes.find(n=>n.id===id), node=member || nodeFor(id,part);
    return note&&node?[{note,part,node}]:[];
  }
  function capture(members) {
    if(!members.length)return null;
    const session=getSession(), scale=display();
    const items=members.map(({note,part,node})=>{
      const captured=snapshotControl(note,part), box=readingBounds(node);
      if(!captured || !node.isConnected || !session.notes.includes(note) || !box.width || !box.height)
        throw new Error('所选控件已变化，请重新选择。');
      const page=part==='card'?note.cardPageIndex??note.pageIndex:note.pageIndex;
      if(part==='card'&&!captured.data.cardSize){
        const ratio=reader.getSinglePageScale(page);
        captured.data.cardSize={width:node.offsetWidth/ratio,height:node.offsetHeight/ratio,autoHeight:true,layoutVersion:3};
      }
      return {...captured,page,box:{left:box.left/scale,top:box.top/scale,width:box.width/scale,height:box.height/scale}};
    });
    const bounds={left:Infinity,top:Infinity,right:-Infinity,bottom:-Infinity};
    for(const {box:b} of items){
      bounds.left=Math.min(bounds.left,b.left);bounds.top=Math.min(bounds.top,b.top);
      bounds.right=Math.max(bounds.right,b.left+b.width);bounds.bottom=Math.max(bounds.bottom,b.top+b.height);
    }
    return {docId:session.doc.id,items,bounds,token:crypto.randomUUID()};
  }
  function copy(members) {
    const snapshot=capture(members);if(!snapshot)return;
    saved=snapshot;
    // Asset reads may finish out of order. Order actual writes and let a newer
    // copy supersede an older image that is still decoding its PNG.
    function publish(items) {
      const work=writing.then(async()=>{
        if(saved!==snapshot)return;
        await navigator.clipboard.write(items);
        published=snapshot;
      });
      writing=work.catch(()=>{});
      return work;
    }
    const job={};pending=job;
    job.done=(async()=>{
      const ticket=new Blob([snapshot.token],{type:MIME});
      if(members.length===1 && members[0].part==='image'){
        await copyImage(members[0].note.id,{[webMime]:ticket},publish);
      }else{
        const summary=members.map(({node,note})=>note.comment||node.innerText||note.quote||'控件').join('\n');
        await publish([new ClipboardItem({[webMime]:ticket,'text/plain':new Blob([summary],{type:'text/plain'})})]);
      }
    })().catch(()=>{
      if(saved===snapshot)toast('已记住控件，可右击批注页选择“粘贴控件”。系统剪贴板写入失败。');
    }).finally(()=>{if(pending===job)pending=null;});
    return job.done;
  }
  function location(point) {
    const p=point||pointer, hit=p&&reader.notesHit(readingPointer(p).clientX,readingPointer(p).clientY);
    const page=hit?.pageIndex??reader.currentPage;
    const lane=reader.getNotesClientRect(page), box=reader.getPageClientRect(page), view=reader.getViewportRect(workspace.viewport);
    if(!lane||!box)return null;
    return {page,x:((hit?readingPointer(p).clientX:Math.max(view.left,lane.left)+12)-lane.left)/lane.width,
      y:((hit?readingPointer(p).clientY:Math.max(view.top,box.top)+12)-box.top)/box.height};
  }
  function insert(snapshot,destination,duplicate=false) {
    if(!snapshot||!canEdit())return false;
    const session=getSession(), first=snapshot.items[0], scale=display();
    const onPdf=duplicate&&first.data.type==='image'&&first.data.surface==='pdf';
    if(!duplicate&&!destination)return false;
    const page=duplicate?first.page:destination.page;
    const lane=onPdf?reader.getPageClientRect(page):reader.getNotesClientRect(page);
    const pageBox=reader.getPageClientRect(page);
    if(!lane||!pageBox)return false;
    const {left,top,right,bottom}=snapshot.bounds;
    const anchorX=duplicate?left*scale+12:lane.left+destination.x*lane.width;
    const anchorY=duplicate?top*scale+12:pageBox.top+destination.y*pageBox.height;
    const x=clamp(anchorX,lane.left,lane.left+lane.width-(right-left)*scale);
    const y=clamp(anchorY,lane.top,lane.top+lane.height-(bottom-top)*scale);
    const copies=cloneControls(snapshot,session.doc.id,item=>{
      const b=item.box, destX=x+(b.left-left)*scale,destY=y+(b.top-top)*scale;
      const index=onPdf?page:reader.notesPageAt(destY+(item.data.type==='image'?b.height*scale/2:0),page);
      const pageRect=reader.getPageClientRect(index);
      if(item.data.type==='image'){
        const dest=onPdf?pageRect:reader.getNotesPageClientRect(index);
        return {pageIndex:index,surface:onPdf?'pdf':'notes',rects:[[(destX-dest.left)/dest.width,(destY-dest.top)/dest.height,b.width*scale/dest.width,b.height*scale/dest.height]]};
      }
      const pageScale=reader.getPageScale(index)*unit();
      const horizontal=item.data.type==='link'?pageScale:unit()*reader.scale/reader.singlePageScale;
      return {pageIndex:index,position:{x:(destX-lane.left)/horizontal,y:(destY-pageRect.top)/pageScale}};
    });
    commit(copies);
    return true;
  }
  function duplicate(members){const snapshot=capture(members);return snapshot&&insert(snapshot,null,true);}
  async function paste(point,data,native=true) {
    const session=getSession();
    if(!saved||!canEdit())return false;
    const destination=location(point),wait=native&&pending;
    if(wait)await wait.done;
    if(session!==getSession())return false;
    let token=!wait&&(data?.getData(MIME)||data?.getData(webMime));
    if(!token&&native){
      // Windows may omit custom types on the DOM paste event. Do not accept
      // stale in-memory content when another application has changed the clipboard.
      try {
        for(const item of await navigator.clipboard.read()){
          if(item.types.includes(webMime)){token=await (await item.getType(webMime)).text();break;}
        }
      }catch{return false;}
    }
    const snapshot=token===published?.token?published:token===saved.token?saved:null;
    return !!snapshot && session===getSession() && insert(snapshot,destination);
  }
  return {selection,copy,duplicate,paste,pasteSaved:point=>insert(saved,location(point)),get available(){return !!saved;}};
}
