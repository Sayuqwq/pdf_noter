import {blockSelector, markSelector, elementAt} from './editor-source-dom.js';

// A caret can sit in a token's text node while logically just outside the
// enclosing span. Include all nested delimiters in the source-position check.
function insideMark(node, offset) {
  let mark = elementAt(node).closest(markSelector);
  if (!mark) return false;
  let outer = mark.parentElement.closest(markSelector);
  while (outer) {
    mark = outer;
    outer = mark.parentElement.closest(markSelector);
  }
  const prefix = node.ownerDocument.createRange();
  prefix.selectNodeContents(mark);
  prefix.setEnd(node, offset);
  const position = prefix.toString().length;
  return position > 0 && position < mark.textContent.length;
}

// A blank source line ends inline parsing. Make the second LF a persistent
// structural break within this edit. Never reinterpret existing user BRs.
function separateBlankLine(selection, insertedNewline = false) {
  const text = selection.focusNode, offset = selection.focusOffset;
  if (!selection.isCollapsed || text?.nodeType !== Node.TEXT_NODE) return;
  const before = text.data.slice(0, offset), after = text.data.slice(offset);
  const next = /^[ \t]*\n/.exec(after);
  let at;
  if (next && /\n[ \t]*$/.test(before)) at = offset + next[0].length - 1;
  else if (insertedNewline && /\n[ \t]*\n$/.test(before)) at = offset - 1;
  else return;
  const tail = text.splitText(at);
  tail.deleteData(0, 1);
  tail.before(text.ownerDocument.createElement('br'));
  if (offset <= at) selection.collapse(text, offset);
  else selection.collapse(tail, offset - at - 1);
}

export function inlineNewlineRange(range){
  const start=elementAt(range.startContainer),end=elementAt(range.endContainer);
  const block=start.closest(blockSelector);
  return !!block && block===end.closest(blockSelector) && !start.closest('table,pre,li,blockquote,h1,h2,h3,h4,h5,h6') &&
    (insideMark(range.startContainer,range.startOffset)||(!range.collapsed&&insideMark(range.endContainer,range.endOffset)));
}

export function insertInlineNewline(selection) {
  const range = selection.getRangeAt(0);
  range.deleteContents();
  const node = range.startContainer, at = range.startOffset;
  if (node.nodeType === Node.TEXT_NODE) {
    node.insertData(at, '\n');
    selection.collapse(node, at + 1);
    separateBlankLine(selection, true);
  } else {
    const newline = node.ownerDocument.createTextNode('\n');
    range.insertNode(newline);
    selection.collapse(newline, 1);
  }
}

export function attachMarkdownLineBreak(editor, {selection, controller, onError}) {
  let composing = false;
  let editedMark = null;
  editor.addEventListener('compositionstart', () => { composing = true; });
  editor.addEventListener('compositionend', () => { composing = false; });
  editor.addEventListener('input', event => {
    const scope = editedMark;
    editedMark = null;
    const caret = selection();
    if (scope && !composing && !event.isComposing && scope.contains(caret?.focusNode)) separateBlankLine(caret);
  }, true);
  editor.addEventListener('beforeinput', event => {
    const paragraph = event.inputType === 'insertParagraph';
    const newline = paragraph || event.inputType === 'insertLineBreak';
    editedMark = null;
    if (!newline && !event.inputType.startsWith('delete') && event.inputType !== 'insertText') return;
    if (!event.cancelable || event.defaultPrevented || event.isComposing || composing || controller.atBlockEdge()) return;
    const caret = selection();
    if (!caret?.rangeCount) return;
    const range = caret.getRangeAt(0);
    if (!editor.contains(range.commonAncestorContainer)) return;
    const start = elementAt(range.startContainer), end = elementAt(range.endContainer);
    const block = start.closest(blockSelector);
    if (!block || block !== end.closest(blockSelector) ||
        start.closest('table,pre,li,blockquote,h1,h2,h3,h4,h5,h6') || !block.querySelector(markSelector)) return;
    if (!newline) {
      if (start.closest(markSelector) || end.closest(markSelector)) editedMark = block;
      return;
    }
    const inline = inlineNewlineRange(range);
    event.preventDefault();
    event.stopImmediatePropagation();
    try {
      controller.native(() => {
        if (inline) insertInlineNewline(caret);
        else editor.ownerDocument.execCommand(paragraph ? 'insertParagraph' : 'insertLineBreak');
      });
    } catch (error) { onError(error); }
  }, true);
}
