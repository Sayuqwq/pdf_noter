import {completeVectorPreview, transferImageFiles, uploadImage} from './image-formats.js';

function singleHtmlImage(html, doc) {
  if (!/<img\b/i.test(html)) return null;
  const template = doc.createElement('template');
  template.innerHTML = html;
  const images = template.content.querySelectorAll('img');
  return images.length === 1 && !template.content.textContent.trim() ? images[0] : null;
}

function embeddedFile(image) {
  const src = image?.getAttribute('src') || '';
  const header = /^data:(image\/(?:png|jpeg|webp|svg\+xml));base64,/i.exec(src);
  if (!header) return null;
  if (src.length > 64 * 1024 * 1024 + header[0].length) throw new Error('剪贴板图片过大。');
  const bytes = Uint8Array.from(atob(src.slice(header[0].length)), c => c.charCodeAt(0));
  return new File([bytes],image.alt || '图片',{type:header[1].toLowerCase()});
}

// An inline image uses the same content-addressed PNG asset that notes already carry.
// Capture the selection while the editor still owns the paste or file-picker gesture.
export function attachEditorImages(editor, {controller, readExplorerFiles, onPending, onError}) {
  let awaitingPaste = false, pending = 0;
  const nativeClipboard = () => window.__pdfNoterOpenFilesToken || window.pdfNoterLinux;

  function capture() {
    return {source:controller.read().commentSource, caret:controller.bookmark()};
  }
  async function insert(position, files, explorer) {
    const imported = explorer ? await readExplorerFiles() : null;
    const entries = imported?.hasFiles ? imported.images : files;
    const errors = [...(imported?.errors || [])];
    const fragment = editor.ownerDocument.createDocumentFragment();
    for (const entry of entries) {
      try {
        const asset = imported?.hasFiles ? await completeVectorPreview(entry) : await uploadImage(entry);
        const image = editor.ownerDocument.createElement('img');
        image.src = '/api/assets/' + asset.id;
        image.alt = entry.name || '图片';
        image.width = asset.width;
        image.height = asset.height;
        fragment.append(image);
      } catch (error) { errors.push(error.message); }
    }
    if (fragment.childElementCount) {
      if (!editor.isConnected || controller.read().commentSource !== position.source)
        throw new Error('编辑位置已改变，请重新插入图片。');
      editor.focus({preventScroll:true});
      if (position.caret) controller.restore(position.caret);
      else {
        const selection = editor.ownerDocument.getSelection();
        selection.selectAllChildren(editor);
        selection.collapseToEnd();
      }
      controller.native(() => {
        const selection = editor.ownerDocument.getSelection();
        const range = selection.getRangeAt(0);
        if (!editor.contains(range.commonAncestorContainer)) throw new Error('请先在批注中选择插入位置。');
        const last = fragment.lastChild;
        range.deleteContents();
        range.insertNode(fragment);
        range.setStartAfter(last);
        range.collapse(true);
        selection.removeAllRanges();
        selection.addRange(range);
      });
    }
    if (errors.length) throw new Error(errors.join('\n'));
  }
  function start(position, files = [], explorer = false) {
    pending++;
    const work = insert(position,files,explorer).finally(() => { pending--; });
    onPending(work);
    work.catch(onError);
  }
  function pasteExplorer() { start(capture(), [], true); }
  editor.parentElement.addEventListener('paste', event => {
    if (!editor.contains(event.target)) return;
    awaitingPaste = false;
    const data = event.clipboardData;
    const files = transferImageFiles(data);
    const text = data?.getData('text/plain') || '', html = data?.getData('text/html') || '';
    if (data?.getData('application/x-leafnote-source')) return;
    const filename = files.some(file => file.name === text.trim()) || data?.types.includes('text/uri-list');
    const single = singleHtmlImage(html, editor.ownerDocument);
    if (!files.length && single) {
      try { const file = embeddedFile(single); if (file) files.push(file); }
      catch (error) { event.preventDefault(); event.stopImmediatePropagation(); onError(error); return; }
    }
    if (files.length && text && !filename && !single) return;
    const explorer = !files.length && event.isTrusted && nativeClipboard() && !html && (!text || filename);
    if (!files.length && !explorer) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    controller.consumePlainPaste();
    start(capture(),files,explorer);
  }, true);
  // Windows can expose only CF_HDROP, without delivering a Chromium paste event.
  editor.addEventListener('keydown', event => {
    awaitingPaste = !event.repeat && !event.shiftKey && !event.altKey && (event.ctrlKey || event.metaKey) &&
      event.key.toLowerCase() === 'v' && nativeClipboard();
  });
  editor.addEventListener('keyup', event => {
    if (awaitingPaste && event.key.toLowerCase() === 'v') {
      awaitingPaste = false;
      pasteExplorer();
    }
  });
  editor.addEventListener('blur', () => { awaitingPaste = false; });
  function choose() {
    const position = capture();
    const input = editor.ownerDocument.createElement('input');
    input.type = 'file'; input.accept = 'image/png,image/jpeg,image/webp,image/svg+xml,.svg';
    input.multiple = true;
    input.onchange = () => { if (input.files.length && editor.isConnected) start(position,[...input.files]); };
    input.click();
  }
  return {choose, pasteExplorer, get pending() { return pending > 0; }};
}
