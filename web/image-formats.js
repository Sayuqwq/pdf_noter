import {readerFetch} from './window-access.js';
export const SVG_TYPE = 'image/svg+xml';
export const IMAGE_TYPES = [SVG_TYPE, 'image/png', 'image/jpeg', 'image/webp'];
const extensions = {png:'image/png', jpg:'image/jpeg', jpeg:'image/jpeg', webp:'image/webp', svg:SVG_TYPE};
export function imageType(file) {
  if (!file) return '';
  const type = file.type?.toLowerCase();
  if (IMAGE_TYPES.includes(type)) return type;
  const extension = file.name?.match(/\.(png|jpe?g|webp|svg)$/i)?.[1].toLowerCase();
  return extensions[extension] || '';
}
export const isImageFile = file => !!imageType(file);
export const isSvg = file => imageType(file) === SVG_TYPE;

export function transferImageFiles(data) {
  const files = Array.from(data?.files || []).filter(isImageFile);
  if (files.length) return files;
  return Array.from(data?.items || []).filter(item => item.kind === 'file')
    .map(item => item.getAsFile()).filter(isImageFile);
}
export function svgSource(text) {
  const value = text?.trim();
  return value && /^(?:<\?xml\b[\s\S]*?\?>\s*)?(?:<!--[\s\S]*?-->\s*)*<svg\b/i.test(value) &&
    /(?:<\/svg\s*>|\/>)\s*$/i.test(value) ? new File([value], 'clipboard.svg', {type:SVG_TYPE}) : null;
}
export const imageUrl = note => note.svgAssetId ? '/api/vector-assets/' + encodeURIComponent(note.svgAssetId) :
  '/api/assets/' + encodeURIComponent(note.assetId);

export async function uploadImage(file, {legacyPreview=false}={}) {
  const type = imageType(file);
  const response = await readerFetch('/api/assets?name=' + encodeURIComponent(file.name || 'clipboard') + (type===SVG_TYPE && !legacyPreview ? '&preview=browser' : ''), {
    method:'POST', headers:{'Content-Type':type,'X-Pdf-Noter':'1'}, body:file,
  });
  const asset = await response.json();
  if (!response.ok) throw new Error(asset.error || '图片上传失败。');
  return completeVectorPreview(asset);
}

export async function completeVectorPreview(asset) {
  if (asset.id || !asset.svgAssetId) return asset;
  // Decode only the server-vetted, self-contained vector. Chromium paints the
  // same fonts, CSS and marker tips here as it does on the reading canvas.
  const image = new Image();
  image.src = imageUrl(asset);
  await image.decode();
  const longest = Math.max(asset.width, asset.height);
  const scale = longest <= 1024 ? 2 : Math.min(1, 2048 / longest);
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.ceil(asset.width * scale));
  canvas.height = Math.max(1, Math.ceil(asset.height * scale));
  canvas.getContext('2d', {willReadFrequently:true}).drawImage(image, 0, 0, canvas.width, canvas.height);
  const png = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
  if (!png) throw new Error('无法生成 SVG 预览。');
  const preview = await uploadImage(png);
  return {...asset, id:preview.id};
}
