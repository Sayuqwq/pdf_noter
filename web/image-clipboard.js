import {IMAGE_TYPES,SVG_TYPE,svgSource,transferImageFiles,isSvg,uploadImage} from './image-formats.js';
import {readerFetch} from './window-access.js';
import {PDF_HIGHLIGHT_STYLES} from './leaf-highlight.js';
export const IMAGE_CLIPBOARD_TYPE = 'web application/x-pdf-noter-image+json';
const MAX_IMAGE = 16 * 1024 * 1024, MAX_META = 24 * 1024 * 1024;
const ASSET = /\/api\/assets\/([a-f0-9]{64})/g;
const fields = ['comment','commentHtml','commentSource','color','style','textColor','cardSize'];
const hex = bytes => [...bytes].map(value => value.toString(16).padStart(2,'0')).join('');
async function hash(blob) { return hex(new Uint8Array(await crypto.subtle.digest('SHA-256',await blob.arrayBuffer()))); }
async function imageHash(blob) {
  const bitmap=await createImageBitmap(blob);
  try {
    const {width,height}=bitmap;
    if(!width || !height || width*height>25000000)throw new Error('剪贴板图片尺寸过大。');
    const canvas=document.createElement('canvas'); canvas.width=width; canvas.height=height;
    const context=canvas.getContext('2d',{willReadFrequently:true}); if(!context)throw new Error('无法读取剪贴板图片。');
    context.drawImage(bitmap,0,0);
    const pixels=context.getImageData(0,0,width,height).data, bytes=new Uint8Array(8+pixels.length);
    const header=new DataView(bytes.buffer); header.setUint32(0,width); header.setUint32(4,height); bytes.set(pixels,8);
    return hex(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)));
  } finally { bitmap.close(); }
}
function encode(bytes) { let value=''; for(let i=0;i<bytes.length;i+=32768)value+=String.fromCharCode(...bytes.subarray(i,i+32768)); return btoa(value); }
function decode(value) { if(typeof value!=='string' || value.length>MAX_META)throw new Error('剪贴板图片数据过大。'); const raw=atob(value); return Uint8Array.from(raw,c=>c.charCodeAt(0)); }
function references(caption) { const found=new Set(); for(const key of ['comment','commentHtml','commentSource']) for(const match of (caption[key] || '').matchAll(ASSET))found.add(match[1]); return found; }
function cleanCaption(input) {
  if(!input || typeof input!=='object' || Array.isArray(input) || Object.keys(input).some(key=>!fields.includes(key)))throw new Error('剪贴板批注格式无效。');
  const result={};
  for(const key of ['comment','commentHtml','commentSource']) { if(input[key]!==undefined && typeof input[key]!=='string')throw new Error('剪贴板批注格式无效。'); result[key]=input[key] || ''; }
  for(const key of ['color','textColor']) if(input[key]!==undefined) { if(typeof input[key]!=='string' || !(key==='textColor' ? /^(#[a-f0-9]{6}|auto)$/i : /^#[a-f0-9]{6}$/i).test(input[key]))throw new Error('剪贴板颜色无效。'); result[key]=input[key]; }
  if(input.style!==undefined) { if(typeof input.style!=='string'||!Object.hasOwn(PDF_HIGHLIGHT_STYLES,input.style))throw new Error('剪贴板样式无效。'); result.style=input.style; }
  if(input.cardSize!==undefined) {
    const v=input.cardSize;
    if(!v || typeof v!=='object' || Object.keys(v).some(k=>!['width','height','autoHeight','layoutVersion','zoomLevel'].includes(k)) || (v.layoutVersion!==undefined && ![2,3].includes(v.layoutVersion)) || !Number.isFinite(v.width) || !Number.isFinite(v.height) || v.width<=0 || v.height<=0 || v.width>100000 || v.height>100000 || (v.autoHeight!==undefined && typeof v.autoHeight!=='boolean'))throw new Error('剪贴板卡片尺寸无效。');
    if(v.zoomLevel!==undefined&&(!Number.isInteger(v.zoomLevel)||v.zoomLevel<1||v.zoomLevel>5))throw new Error('剪贴板批注框缩放等级无效。');
    result.cardSize={width:v.width,height:v.height}; if(v.autoHeight!==undefined)result.cardSize.autoHeight=v.autoHeight;
    if(v.layoutVersion!==undefined)result.cardSize.layoutVersion=v.layoutVersion;
    if(v.zoomLevel!==undefined)result.cardSize.zoomLevel=v.zoomLevel;
  }
  const M=globalThis.LeafMarkdown, R=globalThis.LeafRichText;
  if(!M?.validate || !R?.html)throw new Error('批注编辑器尚未就绪。');
  M.validate(result);
  for(const key of ['commentHtml','commentSource']) {
    const holder=document.createElement('div'); holder.innerHTML=result[key];
    for(const link of holder.querySelectorAll('a[href]')) { const match=/^\/api\/assets\/([a-f0-9]{64})$/.exec(link.getAttribute('href')); if(match)link.setAttribute('href',`https://pdf-noter-assets.invalid/${match[1]}`); }
    const clean=document.createElement('div'); clean.innerHTML=R.html(holder);
    for(const link of clean.querySelectorAll('a[href]')) { const match=/^https:\/\/pdf-noter-assets\.invalid\/([a-f0-9]{64})$/.exec(link.getAttribute('href')); if(match)link.setAttribute('href',`/api/assets/${match[1]}`); }
    result[key]=clean.innerHTML;
  }
  return M.validate(result);
}
async function fetchAsset(id, docId, vector=false) {
  const url=(vector?"/api/vector-assets/":"/api/assets/")+id;
  let response=await fetch(url);
  if(response.status===404) { const reload=await fetch(`/api/documents/${encodeURIComponent(docId)}`); if(reload.ok)response=await fetch(url); }
  if(!response.ok)throw new Error('批注引用的图片不可用，无法复制。');
  const blob=await response.blob(); if(!blob.size || blob.size>MAX_IMAGE || await hash(blob)!==id)throw new Error('批注引用的图片无效。'); return blob;
}
async function upload(blob) {
  const response=await readerFetch('/api/assets?name=clipboard.png',{method:'POST',headers:{'Content-Type':'image/png','X-Pdf-Noter':'1'},body:blob});
  if(!response.ok)throw new Error('粘贴批注图片失败。');
  const result=await response.json(); if(!/^[a-f0-9]{64}$/.test(result.id || ''))throw new Error('图片服务响应无效。'); return result.id;
}

export function createImageClipboard({images,getSession,isAlive,completeEdit,captureCard,onCut,onPending,readExplorerFiles}) {
  function tracked(session, work) { const promise=Promise.resolve().then(work); onPending?.(session,promise); return promise; }
  async function copy(id,{cut=false,withCaption=false,extraFormats,writeClipboard=items=>navigator.clipboard.write(items)}={}) {
    if(completeEdit?.()===false)return false;
    const session=getSession(), note=session?.notes.find(item=>item.id===id && item.type==='image');
    if(!note || !isAlive(session))throw new Error('图片已不可用。');
    const cardValue=cut ? captureCard?.(note) : undefined;
    const cardSnapshot=cardValue === undefined ? undefined : structuredClone(cardValue);
    const snapshot=JSON.stringify(note), captured=structuredClone(note);
    return tracked(session,async()=>{
      const png=await fetchAsset(captured.assetId,session.doc.id);
      const pixelHash=await imageHash(png);
      const caption=withCaption ? cleanCaption(Object.fromEntries(fields.filter(key=>captured[key]!==undefined).map(key=>[key,captured[key]]))) : null;
      const assets={};
      if(caption) for(const assetId of references(caption)) { const blob=await fetchAsset(assetId,session.doc.id); assets[assetId]=encode(new Uint8Array(await blob.arrayBuffer())); }
      const formats={...extraFormats,'image/png':png};
      const payload={version:1,imageHash:pixelHash,caption,assets};
      if(captured.svgAssetId) {
        const svg=await fetchAsset(captured.svgAssetId,session.doc.id,true);
        Object.assign(payload,{version:2,vector:encode(new Uint8Array(await svg.arrayBuffer()))});
        if(ClipboardItem.supports?.(SVG_TYPE))formats[SVG_TYPE]=svg;
      }
      const json=JSON.stringify(payload);
      if(json.length>MAX_META)throw new Error('批注图片超过剪贴板大小限制。');
      formats[IMAGE_CLIPBOARD_TYPE]=new Blob([json],{type:'application/x-pdf-noter-image+json'});
      await writeClipboard([new ClipboardItem(formats)]);
      if(cut && isAlive(session)) { const current=session.notes.find(item=>item.id===id); if(current && JSON.stringify(current)===snapshot)onCut(session,current,withCaption,cardSnapshot); }
      return true;
    });
  }
  async function paste(target,clipboardData,{native=true,onlyFiles=false}={}) {
    const session=getSession(); if(!session?.doc || !isAlive(session))throw new Error('请先打开 PDF。');
    const prepared=images.prepareInsertion(target);
    if(prepared.doc!==session.doc)throw new Error('当前文档已切换。');
    if(!onlyFiles && completeEdit?.()===false)return false;
    // A paste event's DataTransfer can be emptied as soon as its handler returns.
    const files=transferImageFiles(clipboardData);
    const supplied=files[0] || svgSource(clipboardData?.getData?.('text/plain'));
    let metadata=clipboardData?.getData?.(IMAGE_CLIPBOARD_TYPE) || clipboardData?.getData?.(IMAGE_CLIPBOARD_TYPE.slice(4)) || '';
    return tracked(session,async()=>{
      let explorer;
      if(native){
        try { explorer=await readExplorerFiles?.(); }
        catch(error){
          // After focus changes the native window may decline a clipboard read.
          // The original paste event still owns any files already delivered.
          if(error.status!==409 || !files.length || onlyFiles)throw error;
        }
      }
      if(onlyFiles){
        if(!explorer?.images.length){
          if(explorer?.errors.length)throw new Error(explorer.errors.join('\n'));
          return false;
        }
        if(session===getSession() && completeEdit?.()===false)return false;
      }
      if (explorer?.hasFiles || files.length>1) {
        const entries=explorer?.hasFiles ? explorer.images : files;
        const errors=explorer?.hasFiles ? [...explorer.errors] : [];
        let inserted=0;
        for (const file of entries) {
          if (!isAlive(session)) throw new Error('目标文档已关闭。');
          try {
            await images.insertFile(file,target,{prepared,asset:explorer?.hasFiles ? file : undefined});
            inserted++;
          } catch(error) { errors.push(file.name+'：'+error.message); }
        }
        if (errors.length) throw new Error((inserted ? '已粘贴 '+inserted+' 张。' : '')+errors.join('\n'));
        if (!inserted) throw new Error('剪贴板中的文件没有可导入的图片。');
        return true;
      }
      let image=supplied;
      if(!image || (!metadata && native)) {
        try {
          const entries=await navigator.clipboard.read();
          for(const item of entries) {
            const hasPayload=item.types.includes(IMAGE_CLIPBOARD_TYPE);
            const type=hasPayload && !isSvg(supplied) && item.types.includes('image/png')
              ? 'image/png' : IMAGE_TYPES.find(t=>item.types.includes(t));
            if(!type){
              if(!image && item.types.includes('text/plain'))image=svgSource(await (await item.getType('text/plain')).text());
              continue;
            }
            const candidate=await item.getType(type);
            if(!image)image=candidate;
            if(hasPayload && (!supplied || (isSvg(candidate)&&isSvg(supplied) ? await hash(candidate)===await hash(supplied) : !isSvg(candidate)&&!isSvg(supplied)&&await imageHash(candidate)===await imageHash(supplied)))) metadata=await (await item.getType(IMAGE_CLIPBOARD_TYPE)).text();
            break;
          }
        } catch(error) { if(!image)throw error; }
      }
      if(!image || !image.size || image.size>(files.length ? 48*1024*1024 : MAX_IMAGE))throw new Error('剪贴板没有可用图片或图片过大。');
      let caption=null, asset=isSvg(image)?await uploadImage(image):null;
      if(metadata) {
        if(metadata.length>MAX_META)throw new Error('剪贴板批注数据过大。');
        const data=JSON.parse(metadata);
        if(!data || ![1,2].includes(data.version) || !/^[a-f0-9]{64}$/.test(data.imageHash || '') || !data.assets || typeof data.assets!=='object' || Array.isArray(data.assets) || Object.keys(data).some(key=>!['version','imageHash','caption','assets',...(data.version===2?['vector']:[])].includes(key)))throw new Error('剪贴板图片数据无效。');
        const pixels=asset ? await fetchAsset(asset.id,session.doc.id) : image;
        const matches=async candidate=>await imageHash(await fetchAsset(candidate.id,session.doc.id))===data.imageHash;
        let matched=await imageHash(pixels)===data.imageHash;
        if(asset && !matched && data.version===2){
          const legacy=await uploadImage(image,{legacyPreview:true});
          if(await matches(legacy)){asset=legacy;matched=true;}
        }
        if(matched && data.version===2 && !asset){
          const bytes=decode(data.vector);
          const vector=new File([bytes],'clipboard.svg',{type:SVG_TYPE});
          let uploaded=await uploadImage(vector);
          let verified=await matches(uploaded);
          if(!verified){
            uploaded=await uploadImage(vector,{legacyPreview:true});
            verified=await matches(uploaded);
          }
          if(verified){
            asset=uploaded;image=vector;
          }
        }
        if(matched && data.caption!==null) {
          caption=cleanCaption(data.caption); const ids=references(caption), mapping={};
          if(Object.keys(data.assets).some(id=>!ids.has(id)) || [...ids].some(id=>!Object.hasOwn(data.assets,id)))throw new Error('剪贴板批注图片不完整。');
          for(const id of ids) { const bytes=decode(data.assets[id]); const blob=new Blob([bytes],{type:'image/png'}); if(!bytes.length || bytes.length>MAX_IMAGE || await hash(blob)!==id)throw new Error('剪贴板批注图片无效。'); mapping[id]=await upload(blob); }
          for(const key of ['comment','commentHtml','commentSource'])caption[key]=caption[key].replace(ASSET,(_,id)=>`/api/assets/${mapping[id]}`);
          caption=cleanCaption(caption);
        }
      }
      if(!isAlive(session))throw new Error('目标文档已关闭。');
      await images.insertFile(image,target,{prepared,caption,asset});
      return true;
    });
  }
  return {copy,paste};
}
