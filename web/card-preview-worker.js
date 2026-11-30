// Use a low-resolution text pass for a cold overview. Rich text and artwork
// are subsequently supplied by the reader's actual typeset raster.
function firstPaint({w,h,widthPixels,heightPixels,meta,text}){
  const canvas=new OffscreenCanvas(widthPixels,heightPixels),factor=.125;
  const ctx=canvas.getContext('2d',{willReadFrequently:true});
  ctx.scale(factor,factor);ctx.font='9px "Segoe UI",sans-serif';ctx.fillStyle='#8b8f7b';
  ctx.fillText(meta.slice(0,120),26,14);
  ctx.font='15px "Segoe UI","Microsoft YaHei",sans-serif';ctx.fillStyle='#253e36';
  const width=Math.max(1,w-45);
  let y=35;
  for(const paragraph of text.slice(0,1800).split(/\r?\n/)){
    if(!paragraph){y+=25.5;continue;}
    let start=0;
    while(start<paragraph.length&&y<h+15){
      let low=start+1,high=Math.min(paragraph.length,start+Math.ceil(width/3)+1);
      while(low<high){
        const mid=Math.ceil((low+high)/2);
        if(ctx.measureText(paragraph.slice(start,mid)).width<=width)low=mid;else high=mid-1;
      }
      ctx.fillText(paragraph.slice(start,low),31,y);y+=25.5;start=low;
    }
    if(y>=h+15)break;
  }
  return canvas.convertToBlob();
}
self.onmessage=async({data:{id,bitmap,tiles}})=>{
  try{
    const blobs=await Promise.all(tiles.map(tile=>{
      if(!bitmap)return firstPaint(tile);
      const {width,height,y}=tile,canvas=new OffscreenCanvas(width,height);
      canvas.getContext('2d',{willReadFrequently:true}).drawImage(bitmap,0,y,width,height,0,0,width,height);
      return canvas.convertToBlob();
    }));
    self.postMessage({id,blobs});
  }catch{self.postMessage({id});}
  finally{bitmap?.close();}
};
