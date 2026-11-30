// Sheet-space bands. Moving a card or refining one source touches only the
// bands it previously occupied and its new ones. Long outliers stay bounded.
export class ConnectorWindow {
  bands=new Map();
  long=new Set();
  members=new Map();
  clear(){this.bands.clear();this.long.clear();this.members.clear();}
  remove(id){
    for(const band of this.members.get(id)||[]){
      const ids=this.bands.get(band);
      ids.delete(id);if(!ids.size)this.bands.delete(band);
    }
    this.members.delete(id);this.long.delete(id);
  }
  set(id,item){
    this.remove(id);if(!item)return;
    const touched=new Set();
    for(const r of [item.box,...item.sources]){
      const first=Math.floor(r.top/512),last=Math.floor(r.bottom/512);
      if(!Number.isFinite(first)||!Number.isFinite(last)||last-first>32){this.long.add(id);continue;}
      for(let b=first;b<=last;b++)touched.add(b);
    }
    for(const b of touched){
      if(!this.bands.has(b))this.bands.set(b,new Set());
      this.bands.get(b).add(id);
    }
    this.members.set(id,touched);
  }
  collect(top,bottom,ids=new Set()){
    if(!Number.isFinite(top)||!Number.isFinite(bottom)||bottom<top)return ids;
    for(const id of this.long)ids.add(id);
    const first=Math.floor(top/512),last=Math.floor(bottom/512);
    if(last-first>this.bands.size){
      for(const [b,band] of this.bands)if(b>=first&&b<=last)for(const id of band)ids.add(id);
    }else for(let b=first;b<=last;b++)for(const id of this.bands.get(b)||[])ids.add(id);
    return ids;
  }
}
