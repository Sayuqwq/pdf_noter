import {readingRect,screenRect} from './view-rotation.js';
import {selectedSource} from './editor-clipboard.js';

function destination(editor, source, event) {
  const doc = editor.ownerDocument;
  const view = editor.getBoundingClientRect();
  if (event.clientX < view.left || event.clientX >= view.right ||
      event.clientY < view.top || event.clientY >= view.bottom) return null;
  const tree = editor.getRootNode();
  const point = doc.caretPositionFromPoint(event.clientX, event.clientY, tree.host ? {shadowRoots:[tree]} : {});
  if (!point || !editor.contains(point.offsetNode)) return null;
  if (source.collapsed || !editor.contains(source.commonAncestorContainer) ||
      source.isPointInRange(point.offsetNode, point.offset)) return null;
  const range = doc.createRange();
  range.setStart(point.offsetNode, point.offset);
  range.collapse(true);
  return {range, box:readingRect(point.getClientRect?.() || range.getBoundingClientRect()), view:readingRect(view)};
}

export function attachTextDrag(editor, {selection, controller, onError, caretLayer}) {
  const doc = editor.ownerDocument;
  const marker = caretLayer.querySelector('.annotation-drop-caret') || doc.createElement('span');
  marker.className = 'annotation-drop-caret';
  marker.hidden = true;
  marker.setAttribute('aria-hidden','true');
  caretLayer.append(marker);
  let drag = null, pointer = null;
  function updateMarker() {
    const dest = drag && pointer && destination(editor, drag.range, pointer);
    marker.hidden = true;
    if (!dest) return;
    const {box, view} = dest;
    const top = Math.max(box.top, view.top), bottom = Math.min(box.bottom, view.bottom);
    if (bottom <= top || box.left < view.left || box.left > view.right) return;
    const frame=screenRect({left:box.left,top,right:box.left+2,bottom});
    Object.assign(marker.style,{left:frame.left+'px',top:frame.top+'px',width:(frame.right-frame.left)+'px',height:(frame.bottom-frame.top)+'px'});
    marker.hidden = false;
  }
  function leave() { pointer = null; marker.hidden = true; }
  function end() { drag = null; leave(); }
  editor.addEventListener('scroll', updateMarker, true);
  editor.addEventListener('dragstart', event => {
    end();
    const caret = selection();
    if (!event.dataTransfer || !caret?.rangeCount || caret.isCollapsed) return;
    const range = caret.getRangeAt(0).cloneRange();
    if (!editor.contains(range.commonAncestorContainer)) return;
    try {
      const payload = selectedSource(range);
      if (!payload.text) return;
      drag = {range, payload};
      event.dataTransfer.setData('text/plain', payload.text);
      event.dataTransfer.setData('text/html', payload.html);
      event.dataTransfer.effectAllowed = 'move';
    } catch (error) { event.preventDefault(); onError(error); }
  });
  editor.addEventListener('dragover', event => {
    if (!drag) return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = 'move';
    pointer = {clientX:event.clientX,clientY:event.clientY};
    updateMarker();
  });
  editor.addEventListener('dragleave', event => {
    if (!editor.contains(event.relatedTarget)) leave();
  });
  editor.addEventListener('dragend', end);
  editor.addEventListener('drop', event => {
    event.preventDefault();
    if (!drag) return;
    event.stopPropagation();
    const {range, payload} = drag;
    const dest = destination(editor, range, event)?.range;
    end();
    if (!dest) return;
    try {
      controller.change(() => {
        // Insert first: an uneditable destination must never cost the source.
        // Both DOM ranges are live, so moving forwards and backwards uses the
        // same coordinates even when both ends are inside the same text node.
        const s = selection();
        s.removeAllRanges(); s.addRange(dest);
        const inCode = globalThis.LeafRichText.codeAt(editor, s);
        const inserted = inCode ? doc.execCommand('insertText', false, payload.text)
                                : doc.execCommand('insertHTML', false, payload.source);
        if (!inserted) return;
        const landing = s.getRangeAt(0).cloneRange();
        s.removeAllRanges(); s.addRange(range);
        doc.execCommand('delete');
        s.removeAllRanges(); s.addRange(landing);
      });
    } catch (error) { onError(error); }
  });
}
