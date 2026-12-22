import {readingBounds,toReading} from './view-rotation.js';
import {blockSelector, syntaxSelector} from './editor-source-dom.js';

function hitAt(editor, x, y) {
  const doc = editor.ownerDocument;
  const tree = editor.getRootNode();
  const options = tree.host ? {shadowRoots:[tree]} : undefined;
  const point = doc.caretPositionFromPoint?.(x, y, options);
  const text = point?.offsetNode;
  if (text?.nodeType !== Node.TEXT_NODE || !editor.contains(text) || !text.length) return null;
  const offset = point.offset;
  if (offset !== 0 && offset !== text.length || text.parentElement.closest('pre,' + syntaxSelector)) return null;
  const end = offset === text.length;
  const scope = text.parentElement.closest(blockSelector);
  const walker = doc.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
  walker.currentNode = text;
  const tokens = [];
  for (let other; (other = end ? walker.nextNode() : walker.previousNode());) {
    if (!other.length) continue;
    const token = other.parentElement;
    if (!token.matches(syntaxSelector) || token.getClientRects().length ||
        token.closest(blockSelector) !== scope) break;
    tokens.push(token);
  }
  if (!tokens.length) return null;
  const wanted = doc.createRange();
  wanted.setStart(text, offset);
  wanted.collapse(true);

  // At the empty end of a visual line, hit testing returns the last glyph's
  // text node even when the mouse is past the glyph, outside its formatting.
  // Check the actual line rectangle and caret edge so this also works in RTL.
  const glyph = wanted.cloneRange();
  if (end) glyph.setStart(text, offset - 1); else glyph.setEnd(text, 1);
  const box = readingBounds(glyph), edge = readingBounds(wanted).left;
  ({x,y}=toReading(x,y));
  const outside = y >= box.top && y <= box.bottom &&
    ((x > box.right + 0.5 && Math.abs(edge - box.right) < 1) ||
     (x < box.left - 0.5 && Math.abs(edge - box.left) < 1));
  if (outside) {
    for (const token of tokens) {
      const group = token.parentElement;
      if (!group.contains(text) || token !== (end ? group.lastChild : group.firstChild)) break;
      const marker = token.firstChild;
      wanted.setStart(marker, end ? marker.length : 0);
      wanted.collapse(true);
    }
  }
  return {scope, tokens, wanted};
}

export function attachInlinePointer(editor, {selection, controller, onCaret}) {
  let click = null;
  let composing = false;
  const clear = () => { click = null; };
  editor.addEventListener('compositionstart', () => { composing = true; clear(); });
  editor.addEventListener('compositionend', () => { composing = false; });
  editor.addEventListener('pointerdown', event => {
    clear();
    if (composing || event.defaultPrevented || event.pointerType !== 'mouse' || event.button || event.shiftKey || event.ctrlKey ||
        event.metaKey || event.altKey || event.target.closest(syntaxSelector)) return;
    const hit = hitAt(editor, event.clientX, event.clientY);
    if (hit) click = {...hit, x:event.clientX, y:event.clientY};
  }, true);
  editor.addEventListener('pointermove', event => {
    if (click && Math.hypot(event.clientX - click.x, event.clientY - click.y) > 3) clear();
  });
  for (const name of ['pointercancel','pointerleave','dragstart','keydown','blur']) editor.addEventListener(name, clear);
  editor.addEventListener('click', event => {
    const hit = click;
    clear();
    const caret = selection();
    if (!hit || event.defaultPrevented || event.detail !== 1 || !caret?.rangeCount || !caret.isCollapsed ||
        !hit.scope.contains(caret.focusNode) || !editor.contains(hit.wanted.startContainer)) return;
    const gap = caret.getRangeAt(0).cloneRange();
    const order = gap.compareBoundaryPoints(Range.START_TO_START, hit.wanted);
    if (!order) return;
    if (order < 0) gap.setEnd(hit.wanted.startContainer, hit.wanted.startOffset);
    else gap.setStart(hit.wanted.startContainer, hit.wanted.startOffset);
    if (!hit.tokens.some(token => gap.intersectsNode(token))) return;
    const fragment = gap.cloneContents();
    if (fragment.querySelector('br,hr,' + blockSelector)) return;
    for (const token of fragment.querySelectorAll(syntaxSelector)) token.remove();
    if (fragment.textContent) return;
    // Both positions looked identical before live preview revealed the hidden
    // syntax. Use the source position from the original pointer hit.
    caret.collapse(hit.wanted.startContainer, hit.wanted.startOffset);
    controller.reveal();
    onCaret?.();
  });
}
