/* SPDX-License-Identifier: AGPL-3.0-only */
const blocks =
  'p div h1 h2 h3 h4 h5 h6 pre blockquote ul ol li table caption thead tbody tfoot tr th td'.split(' ');
const allowed = new Set([...blocks, ...'a br code em hr mark s strong u'.split(' ')]);
const forbidden =
  'audio,base,button,canvas,embed,form,head,iframe,input,link,math,meta,noscript,object,picture,script,select,source,style,svg,template,textarea,title,track,video';
const aliases = { b: 'strong', i: 'em', del: 's', strike: 's' };

export function safeLink(value) {
  try {
    const url = new URL(value);
    if (['http:', 'https:', 'mailto:', 'file:', 'codex:'].includes(url.protocol)) return url.href;
  } catch {}
  return '';
}

export function holder(doc, value) {
  if (typeof value === 'string') {
    const template = doc.createElement('template');
    template.innerHTML = value;
    const box = template.content.ownerDocument.createElement('div');
    box.append(template.content);
    return box;
  }
  const box = doc.createElement('div');
  if (value) for (const child of value.childNodes) box.append(child.cloneNode(true));
  return box;
}

function attributes(target, source) {
  const tag = target.localName;
  if(tag==='ol'&&/^-?\d{1,9}$/.test(source.getAttribute('start')||''))target.start=source.start;
  if (tag === 'a') {
    const href = safeLink(source.getAttribute('href'));
    if (href) {
      target.setAttribute('href', href);
      target.setAttribute('rel', 'noopener noreferrer');
      target.setAttribute('target', '_blank');
    }
  }
  for (const [element, attr] of [
    ['pre', 'data-leafnote-flowchart'],
    ['blockquote', 'data-leafnote-indent'],
    ['li', 'data-checked']
  ]) {
    const value = source.getAttribute(attr);
    if (tag === element && (value === 'true' || (tag === 'li' && value === 'false')))
      target.setAttribute(attr, value);
  }
  if (tag !== 'th' && tag !== 'td') return;
  const align = source.getAttribute('align') || source.style.textAlign;
  if (['left', 'center', 'right'].includes(align)) target.setAttribute('align', align);
  for (const attr of ['colspan', 'rowspan']) {
    const n = Number(source.getAttribute(attr));
    if (Number.isInteger(n) && n >= 2 && n <= 50) target.setAttribute(attr, n);
  }
}

export function clean(input) {
  const doc = input.ownerDocument;
  const result = holder(doc);
  const stack = [[input, result, 0]];
  let count = 0;
  while (stack.length) {
    const [element, dest, depth] = stack.pop();
    const descendants = [];
    for (const n of element.childNodes) {
      if (++count > 50000 || depth > 60) throw new Error('批注格式内容过于复杂。');
      if (n.nodeType === 3) {
        if (n.data.trim() || !['table', 'thead', 'tbody', 'tfoot', 'tr'].includes(dest.localName))
          dest.append(n.data);
        continue;
      }
      if (n.nodeType !== 1 || n.matches(forbidden)) continue;
      const tag = aliases[n.localName] || n.localName;
      if (tag === 'img') {
        const src = n.getAttribute('src') || '';
        if (/^\/api\/assets\/[a-f0-9]{64}$/.test(src)) {
          const image = doc.createElement('img');
          image.setAttribute('src', src);
          image.alt = n.getAttribute('alt') || '';
          for (const size of ['width','height']) {
            const value = n.getAttribute(size);
            if (/^[1-9]\d{0,5}$/.test(value)) image.setAttribute(size,value);
          }
          dest.append(image);
        }
        continue;
      }
      // A fragment preserves the position of unknown inline wrappers during the iterative walk.
      const copy = allowed.has(tag) ? doc.createElement(tag) : doc.createElement('span');
      if(tag==='span' && n.getAttribute('data-leafnote-literal')==='percent' && n.textContent==='%')
        copy.setAttribute('data-leafnote-literal','percent');
      if (allowed.has(tag)) attributes(copy, n);
      dest.append(copy);
      descendants.push([n, copy, depth + 1]);
    }
    stack.push(...descendants.reverse());
  }
  for (const span of result.querySelectorAll('span:not([data-leafnote-literal])')) span.replaceWith(...span.childNodes);
  return result;
}

export function html(node) {
  return clean(node).innerHTML;
}

export function codeText(node) {
  if (node.nodeType === 3) return node.data;
  let value = '';
  for (const child of node.childNodes) {
    if (child.localName === 'br') value += '\n';
    else {
      if (['p', 'div'].includes(child.localName) && child.previousSibling && !value.endsWith('\n'))
        value += '\n';
      value += codeText(child);
    }
  }
  return value;
}

export function markdownTable(table, cellText) {
  const rows = Array.from(table.rows, (row) => Array.from(row.cells));
  if (!rows.length) return '';
  const line = (cells) => '| ' + cells.join(' | ') + ' |';
  const values = rows.map((row) =>
    line(
      row.map((cell) =>
        cellText(cell)
          .replace(/(?<!\\)\|/g, '\\|')
          .replace(/\n/g, '<br>')
      )
    )
  );
  values.splice(
    1,
    0,
    line(rows[0].map((cell) => ({ center: ':---:', right: '---:' })[cell.getAttribute('align')] || '---'))
  );
  return values.join('\n');
}

function plain(node) {
  if (node.nodeType === 3) return node.data;
  if (node.localName === 'br') return '\n';
  if (node.localName === 'hr') return '\n—\n';
  if (node.localName === 'table') return '\n' + markdownTable(node, (cell) => plain(cell).trim()) + '\n';
  if (node.matches?.('pre[data-leafnote-flowchart]'))
    return '\n```mermaid\n' + codeText(node).trimEnd() + '\n```\n';
  let value = '';
  for (const child of node.childNodes) {
    const block = blocks.includes(child.localName);
    if (block && value && !value.endsWith('\n')) value += '\n';
    value += plain(child);
    if (block && !value.endsWith('\n')) value += '\n';
  }
  return value;
}

export function text(node) {
  return plain(clean(node))
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function clipboardHtml(value, doc) {
  const fragment = /<!--StartFragment-->([\s\S]*?)<!--EndFragment-->/.exec(value);
  const parsed = holder(doc, fragment ? fragment[1] : value);
  parsed.querySelectorAll(forbidden).forEach((n) => n.remove());
  const walker = doc.createTreeWalker(parsed, 4);
  const block = (node) =>
    node?.nodeType === 1 &&
    (node === parsed ||
      blocks.includes(node.localName) ||
      node.matches('section,article,main,header,footer'));
  let leaf;
  while ((leaf = walker.nextNode())) {
    if (
      leaf.parentElement.closest(
        'pre,[style*="pre-wrap"],[style*="white-space: pre"],[style*="break-spaces"]'
      )
    )
      continue;
    let s = leaf.data.replace(/[ \r\n\t\f]+/g, ' ');
    if (block(leaf.previousSibling) || (!leaf.previousSibling && block(leaf.parentNode))) s = s.trimStart();
    if (block(leaf.nextSibling) || (!leaf.nextSibling && block(leaf.parentNode))) s = s.trimEnd();
    leaf.data = s;
  }
  const result = clean(parsed);
  result.normalize();
  while (result.childNodes.length === 1 && result.firstChild.matches?.('div,p'))
    result.replaceChildren(...result.firstChild.childNodes);
  return result.innerHTML;
}

export function commentPairs(box) {
  const pairs = [],
    walker = box.ownerDocument.createTreeWalker(box, NodeFilter.SHOW_TEXT);
  let start = null;
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (node.parentElement.closest('pre,code')) continue;
    for (const match of node.data.matchAll(/(\\*)%%/g)) {
      if (match[1].length % 2) continue;
      const offset = match.index + match[1].length;
      if (!start) {
        start = [node, offset];
        continue;
      }
      const range = box.ownerDocument.createRange();
      range.setStart(...start);
      range.setEnd(node, offset + 2);
      pairs.push(range);
      start = null;
    }
  }
  return pairs;
}

export function render(target, record = {}, editing = false) {
  const doc = target.ownerDocument;
  let box = holder(doc);
  if (record.commentHtml?.trim()) box = clean(holder(doc, record.commentHtml));
  else {
    box.textContent = record.comment || '';
    if (
      !Object.hasOwn(record, 'commentHtml') &&
      typeof record.legacy?.tip === 'string' &&
      record.comment?.trim()
    ) {
      const original = clean(holder(doc, record.legacy.tip));
      if (text(original).replace(/\s+/g, ' ').trim() === record.comment.replace(/\s+/g, ' ').trim())
        box = original;
    }
  }
  if (!editing) {
    for (const range of commentPairs(box).reverse()) {
      const ends = [range.startContainer.parentElement, range.endContainer.parentElement];
      range.deleteContents();
      for (let el of ends)
        while (el && el !== box && !el.textContent.trim() && !el.querySelector('pre,table,hr,img')) {
          const parent = el.parentElement;
          el.remove();
          el = parent;
        }
    }
  }
  target.replaceChildren(...box.childNodes);
}

export function rangeAt(editor, selection) {
  if (!selection?.rangeCount) return null;
  const range = selection.getRangeAt(0);
  return editor.contains(range.commonAncestorContainer) ? range : null;
}

export function insertBlocks(editor, range, nodes) {
  if (!nodes.length) return;
  range.deleteContents();
  const doc = editor.ownerDocument;
  const block = elementOf(range.startContainer).closest('p,h1,h2,h3,h4,h5,h6,div,li,td,th,blockquote');
  if (block && block !== editor && editor.contains(block) && block.matches('p,h1,h2,h3,h4,h5,h6,div')) {
    const tail = doc.createRange();
    tail.selectNodeContents(block);
    tail.setStart(range.startContainer, range.startOffset);
    const following = block.cloneNode(false);
    following.append(tail.extractContents());
    block.after(...nodes);
    if (following.textContent || following.children.length) nodes.at(-1).after(following);
    if (!block.textContent && !block.children.length) block.remove();
  } else {
    const batch = doc.createDocumentFragment();
    batch.append(...nodes);
    range.insertNode(batch);
  }
}

export function elementOf(n) {
  return n?.nodeType === 1 ? n : n?.parentElement;
}
export function selectNode(selection, node, contents = false, collapse) {
  const r = node.ownerDocument.createRange();
  if (contents) r.selectNodeContents(node);
  else r.selectNode(node);
  if (collapse !== undefined) r.collapse(collapse);
  selection.removeAllRanges();
  selection.addRange(r);
  return r;
}

export function selectedBlock(editor, selection, selector) {
  const r = rangeAt(editor, selection);
  if (!r || r.collapsed) return null;
  if (
    r.startContainer === r.endContainer &&
    r.startContainer.nodeType === 1 &&
    r.endOffset === r.startOffset + 1
  ) {
    const node = r.startContainer.childNodes[r.startOffset];
    if (node.matches?.(selector)) return node;
  }
  const ancestor = elementOf(r.commonAncestorContainer)?.closest(selector);
  if (ancestor && r.toString() === ancestor.textContent) return ancestor;
  return null;
}

export function pointAt(root, offset, forward = false) {
  const walker = root.ownerDocument.createTreeWalker(root, 4);
  let node, last;
  while ((node = walker.nextNode())) {
    last = node;
    if (offset < node.length || (offset === node.length && !forward)) return [node, offset];
    offset -= node.length;
  }
  return last ? [last, last.length] : [root, 0];
}

export function textOffset(root, node, offset) {
  const r = root.ownerDocument.createRange();
  r.selectNodeContents(root);
  r.setEnd(node, offset);
  return r.toString().length;
}
