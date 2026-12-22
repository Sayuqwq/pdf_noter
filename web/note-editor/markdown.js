/* SPDX-License-Identifier: AGPL-3.0-only */
import {
  clean,
  clipboardHtml,
  codeText,
  holder,
  html,
  markdownTable,
  pointAt,
  safeLink,
  text
} from './document.js';
import { inlineFragment, styles } from './inline.js';
import { markdown as tableMarkdown } from './table.js';

const headingSelector = 'h1,h2,h3,h4,h5,h6';
const group = '[data-leafnote-md-kind]';
const decorations = '[data-leafnote-md],[data-leafnote-md-token],[data-leafnote-md-heading-token]';
const structural = headingSelector + ',p,div,ul,ol,li,td,th,table,pre,blockquote,hr';
const markers = { strong: '**', b: '**', em: '*', i: '*', mark: '==', del: '~~', s: '~~', strike: '~~' };
const syntax = 'strong,b,i,em,mark,s,strike,del,code,a';
const headingPrefix = /^(#{1,6})(?:[ \t]|$)/;

export function escapeText(s, legacy = false) {
  return s.replace(/\\|`|\*|_|\[|\]|#|~~|==|%%/g, (mark, index) => {
    if (
      mark === '_' &&
      /[\p{L}\p{N}]/u.test(s[index - 1] || ' ') &&
      /[\p{L}\p{N}]/u.test(s[index + 1] || ' ')
    )
      return mark;
    return mark === '%%' && legacy ? mark : '\\' + mark;
  });
}
export function codeLiteral(s) {
  const n = Math.max(0, ...Array.from(s.matchAll(/`+/g), (m) => m[0].length)) + 1;
  const tick = '`'.repeat(n),
    space = /^`|`$/.test(s) || (/^ .+ $/.test(s) && s.trim()) ? ' ' : '';
  return tick + space + s + space + tick;
}
function walkText(root, accept, visit) {
  const walker = root.ownerDocument.createTreeWalker(root, 4),
    nodes = [];
  while (walker.nextNode()) if (accept(walker.currentNode)) nodes.push(walker.currentNode);
  for (const n of nodes) visit(n);
}
function semanticToSource(box, escape = false) {
  if (escape)
    walkText(
      box,
      (n) => !n.parentElement.closest('code,pre'),
      (n) => (n.data = escapeText(n.data, escape === 'legacy'))
    );
  const doc = box.ownerDocument;
  for (const el of Array.from(box.querySelectorAll(syntax)).reverse()) {
    if (el.closest('pre')) continue;
    const tag = el.localName,
      m = markers[tag];
    if (m) el.replaceWith(doc.createTextNode(m), ...el.childNodes, doc.createTextNode(m));
    else if (tag === 'code') el.replaceWith(doc.createTextNode(codeLiteral(codeText(el))));
    else {
      const url = safeLink(el.getAttribute('href'));
      if (url)
        el.replaceWith(
          doc.createTextNode('['),
          ...el.childNodes,
          doc.createTextNode('](' + url.replace(/[\\()]/g, '\\$&') + ')')
        );
      else el.replaceWith(...el.childNodes);
    }
  }
  for(const literal of box.querySelectorAll('[data-leafnote-literal="percent"]'))
    literal.replaceWith(doc.createTextNode('\\%'));
  box.normalize();
  return box;
}

function retag(node, tag) {
  if (node.localName === tag) return node;
  const el = node.ownerDocument.createElement(tag);
  el.append(...node.childNodes);
  node.replaceWith(el);
  return el;
}
export function prepareHeadings(editor, shift = () => {}) {
  if (!editor.querySelector(structural) && headingPrefix.test(editor.textContent)) {
    const p = editor.ownerDocument.createElement('p');
    p.append(...editor.childNodes);
    editor.append(p);
  }
  for (let el of editor.querySelectorAll(headingSelector + ',p,div')) {
    if (el.closest('pre') || el.querySelector(structural)) continue;
    const marked = el.hasAttribute('data-leafnote-md-heading');
    if (!marked && el.matches(headingSelector)) {
      const prefix = '#'.repeat(Number(el.localName.slice(1))) + ' ';
      shift(el, prefix.length);
      el.prepend(prefix);
    }
    const m = headingPrefix.exec(el.textContent);
    if (m) {
      el = retag(el, 'h' + m[1].length);
      el.dataset.leafnoteMdHeading = 'true';
    } else if (marked) retag(el, 'p');
  }
}
function prefixRange(el, count) {
  const r = el.ownerDocument.createRange();
  r.setStart(el, 0);
  r.setEnd(...pointAt(el, count));
  return r;
}
export function stripHeadings(box, shift = () => {}) {
  for (const el of box.querySelectorAll('[data-leafnote-md-heading]')) {
    const m = headingPrefix.exec(el.textContent);
    if (!m) {
      retag(el, 'p');
      continue;
    }
    shift(el, -m[0].length);
    prefixRange(el, m[0].length).deleteContents();
    const n = retag(el, 'h' + m[1].length);
    delete n.dataset.leafnoteMdHeading;
    delete n.dataset.leafnoteMdHeadingActive;
  }
}
export function unstyle(box) {
  for (const n of Array.from(box.querySelectorAll(decorations)).reverse()) n.replaceWith(...n.childNodes);
  box.normalize();
  return box;
}
export function strip(input) {
  const copy = holder(input.ownerDocument, input);
  unstyle(copy);
  stripHeadings(copy);
  return clean(copy);
}
export function inlineSource(box, escape = false) {
  return semanticToSource(strip(box), escape);
}
export function source(target, record = {}) {
  const doc = target.ownerDocument;
  let box;
  if (record.commentSource) box = clean(holder(doc, record.commentSource));
  else {
    box = holder(doc);
    if (record.commentHtml) box = clean(holder(doc, record.commentHtml));
    else {
      box.textContent = record.comment || '';
      if (!Object.hasOwn(record, 'commentHtml') && record.legacy?.tip) {
        const fromTip = clean(holder(doc, record.legacy.tip));
        if (text(fromTip).replace(/\s+/g, ' ').trim() === box.textContent.replace(/\s+/g, ' ').trim())
          box = fromTip;
      }
    }
    semanticToSource(box, 'legacy');
  }
  target.replaceChildren(...box.childNodes);
  return target;
}
function fillInline(box, editing) {
  walkText(
    box,
    (n) => !n.parentElement.closest('pre') && /[`*_\[~=\\%]/.test(n.data),
    (n) => n.replaceWith(inlineFragment(n.data, box.ownerDocument, editing))
  );
}
export function decorate(box) {
  unstyle(box);
  semanticToSource(box);
  prepareHeadings(box);
  fillInline(box, true);
  for (const el of box.querySelectorAll('[data-leafnote-md-heading]')) {
    const m = headingPrefix.exec(el.textContent);
    if (!m) continue;
    const tag = box.ownerDocument.createElement('span');
    tag.setAttribute('data-leafnote-md-heading-token', '');
    tag.append(prefixRange(el, m[0].length).extractContents());
    el.prepend(tag);
  }
  return box;
}
export function render(input) {
  const box = semanticToSource(strip(input));
  fillInline(box, false);
  return clean(box);
}

const item = /^(\s*)([-*+]|\d+[.)])\s+(?:\[([xX ])\]\s+)?(.*)$/;
const fence = /^ {0,3}(`{3,}|~{3,})([\w-]*)\s*$/;
function parseBlocks(value, doc = document) {
  validate({ comment: value });
  const raw = String(value || '').replace(/\r\n?/g, '\n'),
    lines = raw.split('\n'),
    box = holder(doc);
  if (/\|\s*:?-{2,}/.test(raw)) {
    const grid = tableMarkdown(raw, doc);
    if (grid) return semanticToSource(grid, true);
  }
  if (
    !lines.some(
      (s) => item.test(s) || fence.test(s) || /^ {0,3}(#{1,6}\s|>|-{3,}\s*$|\*{3,}\s*$|_{3,}\s*$)/.test(s)
    )
  ) {
    box.textContent = raw;
    return box;
  }
  const element = (type, s, parent = box) => {
    const n = doc.createElement(type);
    n.textContent = s;
    parent.append(n);
    return n;
  };
  let buffer = [];
  const flush = () => {
    if (buffer.length) {
      element('p', buffer.join('\n'));
      buffer = [];
    }
  };
  for (let i = 0; i < lines.length; i++) {
    const s = lines[i],
      start = fence.exec(s),
      head = /^ {0,3}(#{1,6})\s+(.+)$/.exec(s),
      first = item.exec(s);
    if (start) {
      const close = new RegExp('^ {0,3}' + start[1][0] + '{' + start[1].length + ',}\\s*$');
      let j = i + 1;
      while (j < lines.length && !close.test(lines[j])) j++;
      if (j === lines.length) {
        buffer.push(...lines.slice(i));
        break;
      }
      flush();
      const pre = element('pre', lines.slice(i + 1, j).join('\n'));
      if (/^(?:flowchart|mermaid)$/i.test(start[2])) pre.dataset.leafnoteFlowchart = 'true';
      i = j;
      continue;
    }
    if (!s.trim()) {
      flush();
      box.append('\n');
      continue;
    }
    if (head) {
      flush();
      element('h' + head[1].length, head[2].replace(/\s+#+\s*$/, ''));
      continue;
    }
    if (/^ {0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/.test(s)) {
      flush();
      box.append(doc.createElement('hr'));
      continue;
    }
    if (/^ {0,3}>/.test(s)) {
      flush();
      const q = element('blockquote', ''),
        parts = [s.replace(/^ {0,3}> ?/, '')];
      while (/^ {0,3}>/.test(lines[i + 1] || '')) parts.push(lines[++i].replace(/^ {0,3}> ?/, ''));
      element('p', parts.join('\n'), q);
      continue;
    }
    if (first) {
      flush();
      const ordered = /\d/.test(first[2]),
        list = element(ordered ? 'ol' : 'ul', '');
      let match = first;
      while (match) {
        const li = element('li', match[4], list);
        if (match[3] !== undefined) li.dataset.checked = String(match[3].toLowerCase() === 'x');
        const next = item.exec(lines[i + 1] || '');
        if (!next || next[1].length !== first[1].length || /\d/.test(next[2]) !== ordered) break;
        i++;
        match = next;
      }
      continue;
    }
    buffer.push(s);
  }
  flush();
  return box;
}
function serialize(node) {
  if (node.nodeType === 3) return node.data;
  if (node.localName === 'br') return '\n';
  if (node.localName === 'hr') return '---';
  if (node.localName === 'table') return markdownTable(node, (cell) => serializeChildren(cell));
  if (node.localName === 'pre') {
    const code = codeText(node),
      ticks = '`'.repeat(Math.max(3, ...Array.from(code.matchAll(/`+/g), (m) => m[0].length + 1)));
    return ticks + (node.dataset.leafnoteFlowchart === 'true' ? 'mermaid' : '') + '\n' + code + '\n' + ticks;
  }
  if (node.matches?.(headingSelector))
    return '#'.repeat(Number(node.localName[1])) + ' ' + serializeChildren(node);
  if (node.matches?.('ol,ul'))
    return Array.from(
      node.children,
      (li, i) =>
        (node.localName === 'ol' ? i + 1 + '. ' : '- ') +
        (li.dataset.checked !== undefined ? '[' + (li.dataset.checked === 'true' ? 'x' : ' ') + '] ' : '') +
        serializeChildren(li)
    ).join('\n');
  if (node.localName === 'blockquote')
    return serializeChildren(node)
      .split('\n')
      .map((s) => '> ' + s)
      .join('\n');
  return serializeChildren(node);
}
function serializeChildren(node) {
  let out = '',
    priorBlock = false;
  for (const child of node.childNodes) {
    const s = serialize(child),
      block = !!child.matches?.(structural);
    if ((block || priorBlock) && out && !out.endsWith('\n') && !s.startsWith('\n')) out += '\n';
    out += s;
    priorBlock = block;
  }
  return out;
}
function clipboard(input) {
  const copy = holder(input.ownerDocument, input);
  for (const el of copy.querySelectorAll(group)) {
    const first = el.firstChild,
      last = el.lastChild;
    if (!first?.hasAttribute?.('data-leafnote-md-token')) el.prepend(el.dataset.leafnoteMdPrefix || '');
    if (!last?.hasAttribute?.('data-leafnote-md-token')) el.append(el.dataset.leafnoteMdSuffix || '');
  }
  const raw = inlineSource(copy),
    result = { text: serializeChildren(raw), html: html(render(raw)), source: html(raw) };
  validate({ comment: result.text, commentHtml: result.html, commentSource: result.source });
  return result;
}
function fromClipboard(h, t, plain = false, doc = document) {
  validate({ comment: t, commentHtml: h });
  if (plain) {
    const box = holder(doc);
    box.textContent = t.replace(/\r\n?/g, '\n');
    return box.innerHTML;
  }
  if (h) return html(semanticToSource(holder(doc, clipboardHtml(h, doc)), true));
  const box = parseBlocks(t, doc);
  return html(box.childNodes.length === 1 && box.firstChild.localName === 'p' ? box.firstChild : box);
}
export function validate(record = {}) {
  for (const [key, max, name] of [
    ['comment', 100000, '批注文字'],
    ['commentHtml', 200000, '批注格式内容'],
    ['commentSource', 200000, '批注 Markdown 源码']
  ]) {
    if (typeof record[key] === 'string' && record[key].length > max)
      throw new Error(name + '不能超过 ' + max + ' 个字符。');
  }
  return record;
}
export const markdown = {
  source,
  strip,
  decorate,
  render,
  normalize: (box) => semanticToSource(unstyle(box)),
  prepareHeadings,
  stripHeadings,
  styles,
  headingSelector,
  validate,
  inlineSource,
  parseBlocks,
  clipboard,
  fromClipboard,
  clipboardType: 'application/x-leafnote-source'
};
globalThis.LeafMarkdown = markdown;
