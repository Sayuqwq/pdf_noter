/* SPDX-License-Identifier: AGPL-3.0-only */
import { safeLink } from './document.js';

const kinds = { '**': 'strong', __: 'strong', '*': 'em', _: 'em', '~~': 's', '==': 'mark', '%%': 'comment' };
const word = (ch) => Boolean(ch && /[\p{L}\p{N}]/u.test(ch));
const tokenPattern = /\\[\\`*_#\[\]()~=%|]|\n[ \t]*\n|\r\n[ \t]*\r\n|`+|\[|\*{1,3}|_{1,3}|~~|==|%%/g;

function literal(doc, s) {
  return doc.createTextNode(s);
}
function syntax(doc, s) {
  const n = doc.createElement('span');
  n.className = 'leafnote-md-token';
  n.setAttribute('data-leafnote-md-token', '');
  n.textContent = s;
  return n;
}
function styled(doc, editing, kind, open, contents, close, href = '') {
  if (editing) {
    const n = doc.createElement('span');
    n.className = 'leafnote-md leafnote-md-' + kind;
    n.setAttribute('data-leafnote-md', '');
    for (const [name, value] of Object.entries({
      kind,
      open: open.length,
      close: close.length,
      prefix: open,
      suffix: close
    }))
      n.setAttribute('data-leafnote-md-' + name, value);
    n.append(syntax(doc, open), contents);
    if (close) n.append(syntax(doc, close));
    return n;
  }
  if (kind === 'escape') {
    if (contents.textContent !== '%') return contents;
    // Keep an escaped percent separate from a real %% comment delimiter,
    // including after serialization and a subsequent reading-mode render.
    const percent = doc.createElement('span');
    percent.setAttribute('data-leafnote-literal', 'percent');
    percent.append(contents);
    return percent;
  }
  if (kind === 'comment') {
    const f = doc.createDocumentFragment();
    f.append(open, contents, close);
    return f;
  }
  const n = doc.createElement(kind);
  n.append(contents);
  if (kind === 'a') {
    n.href = href;
    n.rel = 'noopener noreferrer';
    n.target = '_blank';
  }
  return n;
}

export function inlineFragment(value, doc, editing = false) {
  const root = doc.createDocumentFragment();
  const opened = [{ out: root }];
  const out = () => opened.at(-1).out;
  const unwind = () => {
    const top = opened.pop();
    out().append(top.mark, top.out);
  };
  const matches = Array.from(value.matchAll(tokenPattern));
  // Build the index of closing code runs once. Unmatched fences stay editable literals.
  const nextCode = new Map(),
    seen = new Map();
  for (let j = matches.length - 1; j >= 0; j--) {
    const [s] = matches[j];
    if (s.startsWith('\n') || s.startsWith('\r')) seen.clear();
    if (s[0] === '`') {
      if (seen.has(s)) nextCode.set(j, seen.get(s));
      seen.set(s, j);
    }
  }
  let pos = 0;
  for (let i = 0; i < matches.length; i++) {
    const m = matches[i],
      mark = m[0],
      start = m.index,
      end = start + mark.length;
    if (start < pos) continue;
    if (start > pos) out().append(value.slice(pos, start));
    pos = end;
    if (mark[0] === '\\') {
      out().append(styled(doc, editing, 'escape', '\\', literal(doc, mark[1]), ''));
      continue;
    }
    if (mark[0] === '\n' || mark[0] === '\r') {
      while (opened.length > 1) unwind();
      root.append(mark);
      continue;
    }
    if (mark[0] === '`') {
      const closing = nextCode.get(i);
      if (closing === undefined) {
        out().append(mark);
        continue;
      }
      const right = matches[closing].index,
        body = value.slice(end, right);
      const display = !editing && /^ [\s\S]* $/.test(body) && body.trim() ? body.slice(1, -1) : body;
      out().append(styled(doc, editing, 'code', mark, literal(doc, display), mark));
      i = closing;
      pos = right + mark.length;
      continue;
    }
    if (mark === '[') {
      const link = /^\[((?:\\.|[^\]\\]){1,4096})\]\(((?:\\.|[^()\\]|\([^()\n]*\)){1,8192})\)/.exec(
        value.slice(start, start + 16384)
      );
      const url = link && safeLink(link[2].replace(/^<|>$/g, '').replace(/\\([\\()])/g, '$1'));
      if (url) {
        out().append(
          styled(doc, editing, 'a', '[', inlineFragment(link[1], doc, editing), '](' + link[2] + ')', url)
        );
        pos = start + link[0].length;
      } else out().append(mark);
      continue;
    }
    const pieces =
      mark.length === 3
        ? opened.at(-1).mark === mark[0]
          ? [mark[0], mark.slice(1)]
          : [mark.slice(1), mark[0]]
        : [mark];
    for (const part of pieces) {
      const top = opened.at(-1),
        underline = part.startsWith('_');
      const canEnd = start > 0 && !/[\r\n]/.test(value[start - 1]) && (!underline || !word(value[end]));
      if (top.mark === part && canEnd) {
        // Keep both stars of a /* ... */ comment when reading pasted code.
        if (top.commentStart && mark === '*' && value[end] === '/') {
          unwind();
          out().append(part);
          continue;
        }
        opened.pop();
        out().append(styled(doc, editing, kinds[part], part, top.out, part));
      } else if (
        opened.length < 60 &&
        value[end] &&
        !/[\r\n]/.test(value[end]) &&
        (!underline || !word(value[start - 1]))
      ) {
        opened.push({
          mark: part,
          commentStart: mark === '*' && value[start - 1] === '/',
          out: doc.createDocumentFragment()
        });
      } else out().append(part);
    }
  }
  if (pos < value.length) out().append(value.slice(pos));
  while (opened.length > 1) unwind();
  return root;
}

export const styles = `
[data-leafnote-md]{white-space:pre-wrap}
[data-leafnote-md-token],[data-leafnote-md-heading-token]{display:none}
[data-leafnote-md-active]>[data-leafnote-md-token],[data-leafnote-md-editing] [data-leafnote-md-token],[data-leafnote-md-heading-active]>[data-leafnote-md-heading-token],[data-leafnote-md-editing] [data-leafnote-md-heading-token]{display:inline}
[data-leafnote-md-kind=strong]{font-weight:bold} [data-leafnote-md-kind=em]{font-style:italic}
[data-leafnote-md-kind=s]{text-decoration:line-through} [data-leafnote-md-kind=mark]{border-radius:2px;background:#fff09b;color:black}
[data-leafnote-md-kind=code]{font-family:Consolas,monospace} [data-leafnote-md-kind=a]{text-decoration:underline;color:#216b97}
[data-leafnote-md-kind=comment],[data-leafnote-md-heading-token]{color:#7c887f}
`;
