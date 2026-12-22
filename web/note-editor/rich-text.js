/* SPDX-License-Identifier: AGPL-3.0-only */
import {
  clean,
  clipboardHtml,
  commentPairs,
  codeText,
  elementOf,
  holder,
  html,
  insertBlocks,
  pointAt,
  rangeAt,
  render,
  selectedBlock,
  selectNode,
  text,
  textOffset
} from './document.js';

export const styles = `
.leafnote-richtext {font:400 var(--leafnote-font-size,15px)/1.7 "Segoe UI","Microsoft YaHei",sans-serif;color:#253e36;text-align:left;white-space:pre-wrap;overflow-wrap:anywhere;user-select:text;tab-size:4;letter-spacing:normal;word-spacing:normal;text-indent:0}
.leafnote-richtext :is(p,div) {margin:0 0 6px}
.leafnote-richtext :is(h1,h2,h3,h4,h5,h6) {font-size:1em;line-height:inherit;margin:6px 0}
.leafnote-richtext h1 {font-size:1.6em} .leafnote-richtext h2 {font-size:1.333333em} .leafnote-richtext h3 {font-size:1.133333em}
.leafnote-richtext :is(ul,ol) {margin:5px 0;padding-inline-start:25px}
.leafnote-richtext pre {font:0.866667em/1.6 Consolas,monospace;white-space:pre-wrap;border-radius:4px;background:#eeeee4;padding:8px;margin:6px 0}
.leafnote-richtext code {font-family:Consolas,monospace} .leafnote-richtext pre code {font:inherit}
.leafnote-richtext a {text-decoration:underline;color:#216b97}
.leafnote-richtext img {max-width:100%;height:auto;vertical-align:middle}
.leafnote-richtext blockquote {margin:6px 0;padding-inline-start:10px;border-inline-start:3px solid #b4cbb6}
.leafnote-richtext blockquote[data-leafnote-indent] {padding:0!important;margin:0 0 0 2em!important;border:0!important;min-width:0}
.leafnote-richtext [data-checked] {list-style-type:none}
.leafnote-richtext [data-checked]::before {content:'☐';margin-inline:-20px 6px} .leafnote-richtext [data-checked="true"]::before {content:'☑'}
.leafnote-richtext hr {margin:8px 0;border:0;border-top:1px solid #cbd3c9}
.leafnote-richtext table {width:100%;max-width:100%;font:inherit;color:inherit;border-collapse:collapse;white-space:normal;margin:8px 0}
.leafnote-richtext :is(th,td) {text-align:left;vertical-align:top;padding:6px 9px;border:1px solid #cbd0c4;white-space:pre-wrap;overflow-wrap:anywhere;min-width:24px}
.leafnote-richtext th {background:#eeeee4} .leafnote-richtext [align="center"] {text-align:center} .leafnote-richtext [align="right"] {text-align:right}
.leafnote-richtext>:first-child,.leafnote-richtext :is(td,th)>:first-child {margin-top:0} .leafnote-richtext>:last-child,.leafnote-richtext :is(td,th)>:last-child {margin-bottom:0}
`;

export function codeAt(editor, selection) {
  const range = rangeAt(editor, selection);
  return (
    range &&
    (elementOf(range.commonAncestorContainer)?.closest('pre') || selectedBlock(editor, selection, 'pre'))
  );
}
const selectedCodeBlock = (editor, sel) => selectedBlock(editor, sel, 'pre');

function installRange(selection, range) {
  selection.removeAllRanges();
  selection.addRange(range);
}
function formatCode(editor, sel, tag) {
  const pre = codeAt(editor, sel);
  if (!pre || !/^(?:p|h[1-6])$/.test(tag)) return false;
  const node = editor.ownerDocument.createElement(tag);
  node.textContent = codeText(pre);
  pre.replaceWith(node);
  selectNode(sel, node, true, false);
  return true;
}

function pasteCode(editor, sel, value, plainText = '') {
  const range = rangeAt(editor, sel),
    doc = editor.ownerDocument;
  if (!range) return false;
  const fragment = clean(holder(doc, value));
  if (!fragment.querySelector('pre')) return false;
  if (codeAt(editor, sel)) {
    doc.execCommand('insertText', false, plainText || codeText(fragment));
    return true;
  }
  const nodes = Array.from(fragment.childNodes);
  insertBlocks(editor, range, nodes);
  selectNode(sel, nodes.at(-1), true, false);
  return true;
}

function flowchartSource(value) {
  const s = String(value ?? '')
    .trim()
    .replace(/\r\n?/g, '\n');
  const raw = /^```(?:flowchart|mermaid)\s*\n([\s\S]*?)\n```$/i.exec(s)?.[1]?.trim() ?? s;
  return /^(flowchart|graph)\s+(TD|LR|TB|RL|BT)\b/.test(raw) ? raw : null;
}
function flowBlock(doc, value) {
  const pre = doc.createElement('pre');
  pre.dataset.leafnoteFlowchart = 'true';
  pre.textContent = value;
  return pre;
}
function pasteFlowchart(editor, sel, text) {
  const source = flowchartSource(text);
  return (
    source !== null &&
    !codeAt(editor, sel) &&
    pasteCode(editor, sel, flowBlock(editor.ownerDocument, source).outerHTML, source)
  );
}
function toggleFlowchart(editor, sel) {
  const pre = codeAt(editor, sel);
  if (pre) {
    if (pre.hasAttribute('data-leafnote-flowchart')) pre.removeAttribute('data-leafnote-flowchart');
    else {
      pre.dataset.leafnoteFlowchart = 'true';
      pre.textContent = flowchartSource(codeText(pre)) ?? codeText(pre);
      selectNode(sel, pre, true, false);
    }
    return true;
  }
  const selected = rangeAt(editor, sel)?.toString(),
    source = flowchartSource(selected) || selected || 'flowchart TB\n    A["开始"] --> B["结束"]';
  if (!pasteCode(editor, sel, flowBlock(editor.ownerDocument, source).outerHTML, source)) return false;
  if (!selected) {
    const fresh = codeAt(editor, sel);
    if (fresh) selectNode(sel, fresh, true);
  }
  return true;
}

function indentCodeBlock(editor, sel, pre, outdent = false) {
  if (!pre || !editor.contains(pre)) return null;
  if (outdent) {
    const parent = pre.parentElement;
    if (!parent.matches('blockquote[data-leafnote-indent]')) return null;
    const tail = parent.cloneNode(false);
    while (pre.nextSibling) tail.append(pre.nextSibling);
    parent.after(pre);
    if (tail.hasChildNodes()) pre.after(tail);
    if (!parent.hasChildNodes()) parent.remove();
  } else {
    const quote = editor.ownerDocument.createElement('blockquote');
    quote.dataset.leafnoteIndent = 'true';
    pre.replaceWith(quote);
    quote.append(pre);
  }
  selectNode(sel, pre);
  return pre;
}

function removeCodeBlock(editor, sel, candidate) {
  const pre = selectedCodeBlock(editor, sel) || candidate;
  if (!pre || !editor.contains(pre)) return false;
  const p = editor.ownerDocument.createElement('p');
  p.append(editor.ownerDocument.createElement('br'));
  let target = pre;
  while (
    target.parentElement.matches('blockquote[data-leafnote-indent]') &&
    target.parentElement.childElementCount === 1
  )
    target = target.parentElement;
  target.replaceWith(p);
  selectNode(sel, p, true, true);
  return true;
}
function markIndents(editor) {
  for (const b of editor.querySelectorAll('blockquote[style]'))
    if (b.style.marginLeft === '40px' && b.style.borderStyle === 'none') b.dataset.leafnoteIndent = 'true';
}
function indent(editor, sel, outdent = false) {
  const pre = codeAt(editor, sel);
  if (!pre) {
    editor.ownerDocument.execCommand(outdent ? 'outdent' : 'indent');
    markIndents(editor);
    return;
  }
  const r = rangeAt(editor, sel),
    start = textOffset(pre, r.startContainer, r.startOffset),
    end = textOffset(pre, r.endContainer, r.endOffset);
  const input = codeText(pre),
    head = input.lastIndexOf('\n', Math.max(0, start - 1)) + 1;
  const lines = input.slice(head, end).split('\n');
  let change = 0;
  const result = lines
    .map((line) => {
      const after = outdent ? line.replace(/^(?: {1,4}|\t)/, '') : '    ' + line;
      change += after.length - line.length;
      return after;
    })
    .join('\n');
  pre.textContent = input.slice(0, head) + result + input.slice(end);
  const restored = editor.ownerDocument.createRange();
  restored.setStart(...pointAt(pre, Math.max(head, start + (r.collapsed ? change : 0))));
  restored.setEnd(...pointAt(pre, Math.max(head, end + change)));
  installRange(sel, restored);
}
function toggleComment(editor, sel) {
  const range = rangeAt(editor, sel);
  if (!range || elementOf(range.startContainer).closest('pre,code')) return;
  const inside = commentPairs(editor).find(
    (pair) =>
      pair.compareBoundaryPoints(Range.START_TO_START, range) <= 0 &&
      pair.compareBoundaryPoints(Range.END_TO_END, range) >= 0
  );
  if (inside) {
    inside.endContainer.deleteData(inside.endOffset - 2, 2);
    inside.startContainer.deleteData(inside.startOffset, 2);
    installRange(sel, inside);
    return;
  }
  if (range.collapsed) {
    const nearest = elementOf(range.startContainer).closest('p,div,li,h1,h2,h3,h4,h5,h6,td,th,blockquote');
    const scope = nearest && editor.contains(nearest) ? nearest : editor;
    const offset = textOffset(scope, range.startContainer, range.startOffset),
      raw = scope.textContent;
    const start = offset ? raw.lastIndexOf('\n', offset - 1) + 1 : 0,
      end = raw.indexOf('\n', offset);
    range.setStart(...pointAt(scope, start));
    range.setEnd(...pointAt(scope, end < 0 ? raw.length : end));
  }
  const contents = range.extractContents(),
    start = editor.ownerDocument.createTextNode('%%'),
    end = start.cloneNode(true);
  contents.prepend(start);
  contents.append(end);
  range.insertNode(contents);
  range.setStartAfter(start);
  range.setEndBefore(end);
  installRange(sel, range);
}

export const richText = {
  styles,
  codeAt,
  selectedCodeBlock,
  html,
  text,
  clipboardHtml,
  render,
  codeText,
  markIndents,
  formatCode,
  pasteCode,
  flowchartSource,
  pasteFlowchart,
  toggleFlowchart,
  indentCodeBlock,
  removeCodeBlock,
  indent,
  toggleComment
};
globalThis.LeafRichText = richText;
