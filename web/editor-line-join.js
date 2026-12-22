import {readingBounds} from './view-rotation.js';
// Logical source operations for LeafNote's live Markdown preview. Chromium may
// include hidden delimiters when editing an adjacent visible text node.
import {blockSelector as blocks, markSelector as mark, syntaxSelector as token, elementAt} from './editor-source-dom.js';
import {unwindEmptyLine} from './editor-empty-line.js';

function markedScope(editor, range) {
  if (!range || !editor.contains(range.startContainer) || !editor.contains(range.endContainer)) return null;
  const start = elementAt(range.startContainer), end = elementAt(range.endContainer);
  if (start.closest('pre,td,th,caption') !== end.closest('pre,td,th,caption') || start.closest('pre')) return null;
  if (start.closest('[data-leafnote-md-heading-token]') || end.closest('[data-leafnote-md-heading-token]')) return null;
  const left = start.closest(blocks), right = end.closest(blocks);
  if (left?.querySelector(mark)) return left;
  if (right !== left && right?.querySelector(mark)) return right;
  return null;
}

function adjacentBlock(editor, block, forward) {
  const side = forward ? 'nextSibling' : 'previousSibling';
  for (let node = block; node && node !== editor; node = node.parentNode) {
    const sibling = node[side];
    if (sibling) {
      const element = elementAt(sibling);
      return element?.querySelector(mark) ? element : null;
    }
  }
  return null;
}

function scrollCaretIntoEditor(editor, caret) {
  if (editor.scrollHeight <= editor.clientHeight || !editor.contains(caret.focusNode)) return;
  const point = editor.ownerDocument.createRange();
  point.setStart(caret.focusNode, caret.focusOffset);
  point.collapse(true);
  let box = readingBounds(point);
  if (!box.height && caret.focusNode.nodeType === Node.ELEMENT_NODE && caret.focusNode.matches('p,div,li') &&
      !caret.focusNode.textContent) box = readingBounds(caret.focusNode);
  if (!box.height) return;
  const viewport = readingBounds(editor), scale = viewport.height / editor.offsetHeight;
  if (!scale) return;
  const top = viewport.top + editor.clientTop * scale;
  const bottom = top + editor.clientHeight * scale;
  if (box.top < top) editor.scrollTop += (box.top - top) / scale;
  else if (box.bottom > bottom) editor.scrollTop += (box.bottom - bottom) / scale;
}

// Move across a visually hidden prefix/suffix at a physical line edge. Native
// Home/End still determines the displayed line, including wrapping and bidi.
function includeLineEdgeSyntax(caret, scope, forward, extend) {
  if (!scope.contains(caret.focusNode)) return;
  const direction = forward ? 'nextSibling' : 'previousSibling';
  let node = caret.focusNode, offset = caret.focusOffset, landing;
  if (node.nodeType === Node.TEXT_NODE) {
    if (offset !== (forward ? node.length : 0)) return;
  } else {
    node = node.childNodes[offset - (forward ? 1 : 0)] || node;
  }
  while (node && node !== scope) {
    if (!node[direction]) { node = node.parentNode; continue; }
    node = node[direction];
    while (node.nodeType === Node.ELEMENT_NODE && node.hasAttribute('data-leafnote-md')) {
      node = forward ? node.firstChild : node.lastChild;
    }
    if (node.nodeType === Node.TEXT_NODE && !node.length) continue;
    if (!node.matches?.(token) || node.getClientRects().length ||
        node !== (forward ? node.parentNode.lastChild : node.parentNode.firstChild)) break;
    landing = node;
  }
  if (landing?.firstChild) {
    const point = landing.firstChild, index = forward ? point.length : 0;
    if (extend) caret.extend(point, index); else caret.collapse(point, index);
  }
}

export function attachMarkdownLineEditing(editor, {selection, controller, onError, blockSelected}) {
  const doc = editor.ownerDocument;
  let composing = false;
  editor.addEventListener('compositionstart', () => {
    composing = true;
    // Only the caret's active inline groups may reveal their delimiters.
    controller.reveal();
  }, true);
  editor.addEventListener('compositionend', () => {
    composing = false;
  });
  editor.addEventListener('keydown', event => {
    if (event.defaultPrevented || composing || event.isComposing || event.altKey || event.metaKey || blockSelected()) return;
    const caret = selection();
    if (!caret?.rangeCount || controller.atBlockEdge()) return;
    const arrow = event.key === 'ArrowLeft' || event.key === 'ArrowRight';
    const edge = event.key === 'Home' || event.key === 'End';
    if (!arrow && !edge) return;
    const range = caret.getRangeAt(0);
    const block = elementAt(caret.focusNode).closest(blocks);
    const scope = edge && event.ctrlKey ? (editor.querySelector(mark) ? editor : null) : markedScope(editor, range);
    // At a paragraph boundary Chromium moves directly into its neighbour. Its
    // first/last delimiter must be reachable even if this paragraph is plain.
    const nearby = arrow && !block?.closest('pre') ?
      [adjacentBlock(editor, block, false), adjacentBlock(editor, block, true)] : [];
    const scopes = [...new Set([scope, ...nearby].filter(Boolean))];
    if (!scopes.length) return;
    const forward = event.key === 'ArrowRight' || event.key === 'End';
    const alter = event.shiftKey ? 'extend' : 'move';
    event.preventDefault();
    if (edge && !event.ctrlKey) {
      caret.modify(alter, forward ? 'forward' : 'backward', 'lineboundary');
      includeLineEdgeSyntax(caret, scope, forward, event.shiftKey);
      controller.reveal();
    } else {
      // Resolve physical left/right with Chromium's own grapheme and bidi
      // navigation, making the underlying source available for this command.
      for (const item of scopes) item.setAttribute('data-leafnote-md-editing', '');
      try {
        caret.modify(alter, arrow ? (forward ? 'right' : 'left') : (forward ? 'forward' : 'backward'),
          edge ? 'documentboundary' : event.ctrlKey ? 'word' : 'character');
        controller.reveal();
      } finally {
        for (const item of scopes) item.removeAttribute('data-leafnote-md-editing');
      }
    }
    // Selection.modify updates the selection without scrolling its editing box.
    scrollCaretIntoEditor(editor, caret);
  });

  editor.addEventListener('beforeinput', event => {
    if (event.defaultPrevented || composing || event.isComposing || !event.cancelable) return;
    const kind = event.inputType;
    if (!['deleteContentBackward','deleteContentForward','deleteWordBackward','deleteWordForward','insertText'].includes(kind)) return;
    const caret = selection();
    if (!caret?.rangeCount || controller.atBlockEdge() || blockSelected()) return;
    if(kind==='deleteContentBackward'&&unwindEmptyLine(editor,caret,controller.change)){event.preventDefault();return;}
    const range = caret.getRangeAt(0);
    const scope = markedScope(editor, range) || markedScope(editor, event.getTargetRanges()[0]);
    if (!scope) return;
    const insert = kind === 'insertText';
    if (insert && typeof event.data !== 'string') return;
    event.preventDefault();
    try {
      // The vendor beforeinput listener already captured its undo snapshot and
      // handled paired typing. A plain same-block insertion keeps its normal
      // typing group. Mutate the source selection, never a painted target range.
      if (insert && (range.collapsed ||
          (elementAt(range.startContainer).closest(blocks) === elementAt(range.endContainer).closest(blocks) &&
           !range.cloneContents().querySelector('table,' + blocks)))) {
        const text = doc.createTextNode(event.data);
        range.deleteContents();
        range.insertNode(text);
        caret.collapse(text, text.length);
        editor.dispatchEvent(new InputEvent('input', {bubbles:true, inputType:kind, data:event.data}));
        queueMicrotask(() => { if (editor.isConnected) scrollCaretIntoEditor(editor, caret); });
        return;
      }
      controller.native(() => {
        if (insert) { doc.execCommand('insertText', false, event.data); return; }
        const backward = kind.endsWith('Backward');
        if (kind.startsWith('deleteWord') && caret.isCollapsed) {
          caret.modify('extend', backward ? 'backward' : 'forward', 'word');
          if (caret.isCollapsed) return;
        }
        doc.execCommand(backward ? 'delete' : 'forwardDelete');
      });
    } catch (error) { onError(error); }
  });
}
