import {uploadImage} from './image-formats.js';

const formats={'image/png':'png','image/jpeg':'jpg','image/webp':'webp','image/svg+xml':'svg'};
const budget=48*1024*1024;

/** Chunks are private to one open tab and batch. Keep digests for retry receipts,
 * release decoded bytes once the existing image/vetted-vector pipeline succeeds. */
export async function stageImage(batch,{uploadId,part,final,mimeType,data}) {
  if(!Object.hasOwn(formats,mimeType)||!data?.length||data.length>1048576||
      !Number.isInteger(part)||part<0||part>255)throw Error('图片分块无效。');
  const binary=atob(data),bytes=Uint8Array.from(binary,c=>c.charCodeAt(0));
  const digest=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))).join('.');
  const file=batch.uploads.get(uploadId) || {mimeType,parts:[],digests:[]};
  const receipt=()=>({uploadId,nextPart:file.digests.length,ready:!!file.asset,
    ...(file.asset?{width:file.asset.width,height:file.asset.height}:{})});
  if(file.mimeType!==mimeType)throw Error('同一图片不能更换格式。');
  if(part<file.digests.length){
    if(file.digests[part]!==digest||final!==(file.finalPart===part))throw Error('这一个分块已经用于其他图片内容。');
    return receipt();
  }
  if(part!==file.digests.length||file.asset)throw Error('请按 nextPart 的顺序上传图片。');
  if(!batch.uploads.has(uploadId)&&batch.uploads.size>=100)throw Error('本批已达到暂存图片数量上限。');
  if(batch.uploadBytes+bytes.length>budget)throw Error('本批上传图片超过 48 MiB。');
  if(!bytes.length)throw Error('图片分块为空。');
  if(final){
    const blob=new File([...file.parts,bytes],'annotation.'+formats[mimeType],{type:mimeType});
    file.asset=await uploadImage(blob);
    file.parts=[];file.finalPart=part;
  }else file.parts.push(bytes);
  file.digests.push(digest);batch.uploadBytes+=bytes.length;
  batch.uploads.set(uploadId,file);
  return receipt();
}
