/* SPDX-License-Identifier: AGPL-3.0-only */
import {
  clipboardHtml,
  elementOf,
  holder,
  insertBlocks,
  rangeAt,
  selectedBlock,
  selectNode,
  text as plainText
} from './document.js';
import { inlineFragment } from './inline.js';

const maxRows = 200,
  maxColumns = 50;
function checkGrid(h, w) {
  if (h > maxRows || w > maxColumns) throw new Error('表格过大，请拆分后粘贴。');
}
function current(editor, sel) {
  const r = rangeAt(editor, sel);
  const cell = r && elementOf(r.startContainer)?.closest('td,th');
  if (!cell || !editor.contains(cell)) return null;
  return { cell, table: cell.closest('table'), row: cell.parentElement.rowIndex, col: cell.cellIndex };
}
function selectedTable(editor,sel){
  const r=rangeAt(editor,sel);
  // A selection inside one cell may contain all the text in a one-cell
  // table. Only a selection of the table itself should act on the grid.
  if(r && elementOf(r.commonAncestorContainer)?.closest('td,th')){
    return r.startContainer===r.endContainer && r.endOffset===r.startOffset+1 &&
      r.startContainer.childNodes[r.startOffset]?.nodeName==='TABLE'
      ?r.startContainer.childNodes[r.startOffset]:null;
  }
  return selectedBlock(editor,sel,'table');
}
function makeCell(doc, header, align) {
  const n = doc.createElement(header ? 'th' : 'td');
  if (align) n.setAttribute('align', align);
  n.append(doc.createElement('br'));
  return n;
}
function makeTable(doc, h, w, align = []) {
  checkGrid(h, w);
  const t = doc.createElement('table'),
    head = t.createTHead(),
    body = t.createTBody();
  for (let y = 0; y < h; y++) {
    const row = (y === 0 ? head : body).insertRow();
    for (let x = 0; x < w; x++) row.append(makeCell(doc, !y, align[x]));
  }
  return t;
}
function splitRow(s) {
  // Pipes inside a code span or escaped for Markdown belong to their cell.
  const cells = [];
  let cell = '',
    fence = '',
    escaped = false;
  for (const tok of s
    .trim()
    .replace(/^\||(?<!\\)\|$/g, '')
    .match(/`+|[\s\S]/g) || []) {
    if (escaped) {
      cell += tok === '|' ? '|' : '\\' + tok;
      escaped = false;
      continue;
    }
    if (tok === '\\') {
      escaped = true;
      continue;
    }
    if (tok[0] === '`') fence = fence === tok ? '' : fence || tok;
    if (tok === '|' && !fence) {
      cells.push(cell.trim());
      cell = '';
    } else cell += tok;
  }
  cells.push((cell + (escaped ? '\\' : '')).trim());
  return cells;
}

export function markdown(value, doc = document) {
  const lines = value.replace(/\r\n?/g, '\n').split('\n');
  const box = holder(doc);
  let buffered = [],
    found = false;
  function flush() {
    if (!buffered.length) return;
    const p = doc.createElement('p');
    p.textContent = buffered.join('\n');
    box.append(p);
    buffered = [];
  }
  for (let i = 0; i < lines.length; i++) {
    const widths = lines[i + 1] && lines[i].includes('|') ? splitRow(lines[i + 1]) : [];
    if (!widths.length || !widths.every((s) => /^:?-{2,}:?$/.test(s))) {
      buffered.push(lines[i]);
      continue;
    }
    const rows = [splitRow(lines[i])];
    i++;
    if (rows[0].length !== widths.length) {
      buffered.push(lines[i - 1], lines[i]);
      continue;
    }
    while (i + 1 < lines.length && lines[i + 1].includes('|')) rows.push(splitRow(lines[++i]));
    flush();
    found = true;
    const align = widths.map((s) =>
      s.endsWith(':') ? (s.startsWith(':') ? 'center' : 'right') : s.startsWith(':') ? 'left' : ''
    );
    const table = makeTable(doc, rows.length, widths.length, align);
    rows.forEach((row, y) =>
      row.slice(0, widths.length).forEach((s, x) => {
        if (s) table.rows[y].cells[x].replaceChildren(inlineFragment(s, doc));
      })
    );
    box.append(table);
  }
  flush();
  return found ? box : null;
}
function install(editor, sel, content, old, row = 0, col = 0) {
  const table = content.localName === 'table' ? content : content.querySelector('table');
  if (!table?.rows[0]?.cells[0]) return false;
  if (editor.innerHTML.length - (old?.outerHTML.length || 0) + content.outerHTML.length > 200000)
    throw new Error('表格内容过长，请拆分到多条批注中。');
  if (old) old.replaceWith(table);
  else {
    const r = rangeAt(editor, sel);
    if (!r) return false;
    insertBlocks(editor, r, table === content ? [table] : Array.from(content.childNodes));
  }
  editor.focus({ preventScroll: true });
  selectNode(sel, table.rows[row]?.cells[col] || table.rows[0].cells[0], true);
  return true;
}
function addRow(t, index) {
  const w = t.rows[0].cells.length;
  checkGrid(t.rows.length + 1, w);
  const body = t.tBodies[0] || t.createTBody();
  const row = t.ownerDocument.createElement('tr');
  for (const td of t.rows[0].cells) row.append(makeCell(t.ownerDocument, false, td.getAttribute('align')));
  const next = t.rows[Math.max(1, index)];
  if (next) next.before(row);
  else body.append(row);
}
function addColumn(t, index) {
  checkGrid(t.rows.length, t.rows[0].cells.length + 1);
  for (const row of t.rows) {
    const cell = makeCell(t.ownerDocument, !row.rowIndex);
    if (row.cells[index]) row.cells[index].before(cell);
    else row.append(cell);
  }
}
function editableGrid(table) {
  const occupied = new Set(),
    cells = [],
    align = [];
  let width = 0,
    height = table.rows.length;
  for (const row of table.rows) {
    let x = 0;
    const y = row.rowIndex;
    for (const cell of row.cells) {
      while (occupied.has(y * maxColumns + x) && x < maxColumns) x++;
      const bottom = y + Math.max(1, cell.rowSpan),
        right = x + cell.colSpan;
      checkGrid(bottom, right);
      width = Math.max(width, right);
      height = Math.max(height, bottom);
      for (let v = y; v < bottom; v++) for (let u = x; u < right; u++) occupied.add(v * maxColumns + u);
      cells.push({ cell, x, y });
      align[x] ||= cell.getAttribute('align');
      x = right;
    }
  }
  if (!width) return null;
  const grid = makeTable(table.ownerDocument, height, width, align);
  for (const { cell, x, y } of cells) {
    const dest = grid.rows[y].cells[x];
    if (cell.querySelector('table')) dest.textContent = plainText(cell);
    else dest.replaceChildren(...Array.from(cell.childNodes, (n) => n.cloneNode(true)));
  }
  if (table.caption) grid.prepend(table.caption.cloneNode(true));
  return grid;
}
function paste(editor, sel, html, text, prepare = (x) => x) {
  if (!rangeAt(editor, sel) || elementOf(sel.anchorNode)?.closest('pre,code')) return false;
  if (!/<table\b/i.test(html) && !/\|\s*:?-{2,}/.test(text)) return false;
  if (html.length > 200000 || text.length > 100000) throw new Error('表格内容过长，请拆分后粘贴。');
  const doc = editor.ownerDocument;
  let box = holder(doc, clipboardHtml(html, doc));
  if (!box.querySelector('table')) box = markdown(text, doc);
  if (!box?.querySelector('table')) return false;
  for (const table of box.querySelectorAll('table')) {
    if (table.parentElement.closest('table')) continue;
    const normalized = editableGrid(table);
    if (!normalized) return false;
    table.replaceWith(normalized);
  }
  box = prepare(box);
  const at = current(editor, sel),
    source = box.querySelector('table');
  checkGrid(source.rows.length, Math.max(...Array.from(source.rows, (r) => r.cells.length)));
  if (!at) return install(editor, sel, box, null);
  if (
    box.querySelectorAll('table').length !== 1 ||
    Array.from(box.childNodes).some((n) => n !== source && n.textContent.trim())
  ) {
    editor.ownerDocument.execCommand('insertText', false, box.innerText || box.textContent);
    return true;
  }
  const target = editableGrid(at.table);
  if (!target) return false;
  for (const r of source.rows) {
    const y = at.row + r.rowIndex;
    while (target.rows.length <= y) addRow(target, target.rows.length);
    for (const td of r.cells) {
      const x = at.col + td.cellIndex;
      while (target.rows[y].cells.length <= x) addColumn(target, target.rows[0].cells.length);
      const cell = target.rows[y].cells[x];
      cell.replaceChildren(...Array.from(td.childNodes, (n) => n.cloneNode(true)));
      if (td.hasAttribute('align')) cell.setAttribute('align', td.getAttribute('align'));
    }
  }
  return install(editor, sel, target, at.table, at.row, at.col);
}
function create(editor, sel) {
  return !current(editor, sel) && install(editor, sel, makeTable(editor.ownerDocument, 2, 2));
}
function action(editor, sel, name) {
  const at = current(editor, sel);
  if (!at) return false;
  const doc = editor.ownerDocument,
    t = editableGrid(at.table);
  if (!t) return false;
  let y = at.row,
    x = at.col;
  const row = t.rows[y],
    height = t.rows.length,
    width = row.cells.length;
  if (
    name === 'paragraph-after' ||
    name === 'delete-table' ||
    (name === 'col-delete' && width === 1) ||
    (name === 'row-delete' && height === 1)
  ) {
    const p = doc.createElement('p');
    p.append(doc.createElement('br'));
    if (name === 'paragraph-after') at.table.after(p);
    else at.table.replaceWith(p);
    selectNode(sel, p, true, true);
    return true;
  }
  switch (name) {
    case 'row-before':
    case 'row-after':
      y = Math.max(1, y + (name === 'row-after' ? 1 : 0));
      addRow(t, y);
      break;
    case 'col-before':
    case 'col-after':
      x += name === 'col-after' ? 1 : 0;
      addColumn(t, x);
      break;
    case 'row-delete':
      if (!y) return false;
      row.remove();
      y = Math.min(y, height - 2);
      break;
    case 'col-delete':
      for (const r of t.rows) r.deleteCell(x);
      x = Math.min(x, width - 2);
      break;
    case 'row-up':
    case 'row-down': {
      const other = y + (name === 'row-up' ? -1 : 1);
      if (other < 1 || !y || other >= height) return false;
      if (other < y) t.rows[other].before(row);
      else t.rows[other].after(row);
      y = other;
      break;
    }
    case 'col-left':
    case 'col-right': {
      const other = x + (name === 'col-left' ? -1 : 1);
      if (other < 0 || other >= width) return false;
      for (const r of t.rows) {
        const a = r.cells[x],
          b = r.cells[other];
        if (other < x) b.before(a);
        else b.after(a);
      }
      x = other;
      break;
    }
    case 'align-left':
    case 'align-right':
    case 'align-center':
      for (const r of t.rows) r.cells[x].setAttribute('align', name.slice(6));
      break;
    case 'sort-asc':
    case 'sort-desc': {
      const rows = Array.from(t.rows).slice(1);
      const sign = name === 'sort-asc' ? 1 : -1;
      rows.sort(
        (a, b) =>
          sign * a.cells[x].textContent.localeCompare(b.cells[x].textContent, undefined, { numeric: true })
      );
      (t.tBodies[0] || t.createTBody()).append(...rows);
      y = row.rowIndex;
      break;
    }
    default:
      return false;
  }
  return install(editor, sel, t, at.table, y, x);
}
function key(editor, sel, event) {
  if (
    event.isComposing ||
    event.altKey ||
    event.ctrlKey ||
    event.metaKey ||
    !['Tab', 'Enter'].includes(event.key)
  )
    return false;
  const at = current(editor, sel);
  if (!at) return false;
  event.preventDefault();
  if (event.key === 'Enter' && event.shiftKey) {
    editor.ownerDocument.execCommand('insertLineBreak');
    return true;
  }
  let y = at.row,
    x = at.col;
  if (event.key === 'Enter') y++;
  else {
    x += event.shiftKey ? -1 : 1;
    if (x >= at.table.rows[y].cells.length) {
      y++;
      x = 0;
    }
    if (x < 0) {
      y = Math.max(0, y - 1);
      x = at.row ? at.table.rows[y].cells.length - 1 : 0;
    }
  }
  if (y === at.table.rows.length) addRow(at.table, y);
  selectNode(sel, at.table.rows[y].cells[x], true);
  return true;
}
globalThis.LeafTables = { current, selectedTable, markdown, create, action, paste, key };
