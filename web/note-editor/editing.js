/* SPDX-License-Identifier: AGPL-3.0-only */
import { codeText, elementOf, holder, html, rangeAt, selectNode, text } from './document.js';
import {
  decorate,
  inlineSource,
  markdown,
  prepareHeadings,
  render,
  source,
  stripHeadings,
  unstyle
} from './markdown.js';
const blocks = 'p,div,pre,li,td,th,h1,h2,h3,h4,h5,h6,blockquote,caption';
const group = '[data-leafnote-md-kind]';
const pairs = new Map(
  Array.from('*_~`=%([{"\'（【「『“‘《', (c, i) => [c, Array.from('*_~`=%)]}"\'）】」』”’》')[i]])
);

function offsetIn(scope, node, offset) {
  const r = scope.ownerDocument.createRange();
  r.selectNodeContents(scope);
  r.setEnd(node, offset);
  const f = r.cloneContents();
  return f.textContent.length + f.querySelectorAll('br,img').length;
}
function resolveOffset(scope, offset, forward = false) {
  const w = scope.ownerDocument.createTreeWalker(scope, 5);
  let n;
  while ((n = w.nextNode())) {
    if (n.nodeType === 3) {
      if (offset < n.length || (!forward && offset === n.length)) return [n, offset];
      offset -= n.length;
    } else if (n.localName === 'br' || n.localName === 'img') {
      if (offset === 0) return [n.parentNode, Array.prototype.indexOf.call(n.parentNode.childNodes, n)];
      offset--;
    }
  }
  return [scope, scope.childNodes.length];
}
function attach(editor, { selection, onChange = () => {}, onError = () => {}, clipboardBlock = () => null }) {
  const doc = editor.ownerDocument,
    tree = editor.getRootNode();
  let composing = false,
    dead = false,
    writing = false,
    queued = '',
    before = null,
    lastKind = '',
    lastTime = 0,
    plain = false;
  let edge = null,
    indicator = null;
  let carets = null;
  const undo = [],
    redo = [];
  function capturePoint(n, offset) {
    if (n.nodeType === 1) {
      const next = n.childNodes[offset],
        prev = n.childNodes[offset - 1];
      const whole = next?.matches?.('pre,table') ? next : prev?.matches?.('pre,table') ? prev : null;
      if (whole)
        return {
          item: Array.from(editor.querySelectorAll('pre,table')).indexOf(whole),
          after: whole === prev
        };
    }
    const scope = elementOf(n)?.closest(blocks);
    const idx =
      scope && editor.contains(scope) ? Array.from(editor.querySelectorAll(blocks)).indexOf(scope) : -1;
    return { idx, pos: offsetIn(idx < 0 ? editor : scope, n, offset), forward: offset === 0 };
  }
  function position(p) {
    if (p.item !== undefined) {
      const el = editor.querySelectorAll('pre,table')[p.item];
      if (el)
        return [el.parentNode, Array.prototype.indexOf.call(el.parentNode.childNodes, el) + Number(p.after)];
    }
    return resolveOffset(editor.querySelectorAll(blocks)[p.idx] || editor, p.pos || 0, p.forward);
  }
  function bookmark() {
    const s = selection();
    return s?.rangeCount && editor.contains(s.anchorNode) && editor.contains(s.focusNode)
      ? [capturePoint(s.anchorNode, s.anchorOffset), capturePoint(s.focusNode, s.focusOffset)]
      : null;
  }
  function restore(saved) {
    if (saved) selection().setBaseAndExtent(...position(saved[0]), ...position(saved[1]));
  }
  function showEdge() {
    if (!indicator) return;
    indicator.hidden = !edge?.node.isConnected || tree.activeElement !== editor;
    if (indicator.hidden) return;
    const rect = edge.node.getBoundingClientRect();
    const view = editor.getBoundingClientRect(),
      y = edge.after ? rect.bottom : rect.top;
    indicator.hidden =
      y < view.top || y + 2 > view.bottom || rect.right <= view.left || rect.left >= view.right;
    indicator.style.left = Math.max(rect.left, view.left + 2) + 'px';
    indicator.style.top = y + 'px';
    indicator.style.width =
      Math.max(0, Math.min(rect.right, view.right) - Math.max(rect.left, view.left + 2)) + 'px';
  }
  function clearEdge() {
    edge = null;
    showEdge();
  }
  function blockEdge(node, after) {
    if (!editor.contains(node)) return false;
    edge = { node, after };
    const r = selectNode(selection(), node);
    r.collapse(!after);
    if (!indicator) {
      indicator = doc.createElement('span');
      indicator.className = 'leafnote-block-caret';
      indicator.setAttribute('aria-hidden', 'true');
      editor.after(indicator);
    }
    showEdge();
    return true;
  }
  function addBoundaryParagraph() {
    if (!edge?.node.isConnected) return false;
    const p = doc.createElement('p');
    p.append(doc.createElement('br'));
    edge.node[edge.after ? 'after' : 'before'](p);
    clearEdge();
    selectNode(selection(), p, true, true);
    return true;
  }
  function reveal() {
    showEdge();
    const r = tree.activeElement === editor && !edge && rangeAt(editor, selection());
    const active = new Set();
    if (r) {
      if (r.collapsed) {
        for (let n = elementOf(r.startContainer); n && n !== editor; n = n.parentElement)
          if (n.matches(group + ',[data-leafnote-md-heading]')) active.add(n);
        const boundary = elementOf(r.startContainer).closest(blocks) || editor;
        for (const before of [false, true]) {
          let node = r.startContainer;
          if (node.nodeType === 3 && r.startOffset !== (before ? 0 : node.length)) continue;
          let neighbour = node.nodeType === 1 && node.childNodes[r.startOffset - (before ? 1 : 0)];
          while (!neighbour && node !== boundary && node !== editor) {
            neighbour = before ? node.previousSibling : node.nextSibling;
            node = node.parentElement;
          }
          while (neighbour?.nodeType === 1 && !neighbour.matches(blocks + ',br,hr,ul,ol,table')) {
            if (neighbour.matches(group)) active.add(neighbour);
            neighbour = before ? neighbour.lastChild : neighbour.firstChild;
          }
        }
      } else
        for (const n of editor.querySelectorAll(group + ',[data-leafnote-md-heading]'))
          if (r.intersectsNode(n)) active.add(n);
    }
    for (const n of editor.querySelectorAll(group + ',[data-leafnote-md-heading]')) {
      n.toggleAttribute(
        n.matches(group) ? 'data-leafnote-md-active' : 'data-leafnote-md-heading-active',
        active.has(n)
      );
    }
  }
  function adjust(saved, el, delta) {
    if (!saved) return;
    const scopes = editor.querySelectorAll(blocks);
    for (const p of saved)
      if (p.idx !== undefined && (scopes[p.idx] || editor).contains(el)) {
        const start = offsetIn(scopes[p.idx] || editor, el, 0);
        if (p.pos >= start) p.pos = start + Math.max(0, p.pos - start + delta);
      }
  }
  function repaint(saved = bookmark()) {
    prepareHeadings(editor, (el, delta) => {
      adjust(saved, el, delta);
      for(const pair of carets?.extra()||[])adjust(pair,el,delta);
    });
    decorate(editor);
    restore(saved);
    reveal();
  }
  decorate(editor);
  const snapshot = () => ({ html: html(inlineSource(editor)), caret: bookmark(), extra:structuredClone(carets?.extra()||[]) });
  let present = snapshot();
  function flush(kind = queued || 'command') {
    queued = '';
    if (writing || composing || dead) return;
    repaint();
    const now = snapshot(),
      time = Date.now();
    if (now.html !== present.html) {
      if (kind !== 'insertText' || lastKind !== kind || time - lastTime > 750 || !undo.length)
        undo.push(before || present);
      if (undo.length > 120) undo.shift();
      lastKind = kind;
      lastTime = time;
      redo.length = 0;
    }
    before = null;
    present = now;
    onChange();
  }
  function schedule(kind) {
    queued = kind || 'command';
    queueMicrotask(() => {
      if (queued && !composing) flush();
    });
  }
  function change(fn) {
    if (writing) return fn();
    if (queued) flush();
    before = snapshot();
    writing = true;
    lastKind = '';
    try {
      return fn();
    } finally {
      writing = false;
      flush('command');
    }
  }
  function native(fn) {
    return change(() => {
      addBoundaryParagraph();
      const saved = bookmark();
      unstyle(editor);
      stripHeadings(editor, (el, d) => adjust(saved, el, d));
      restore(saved);
      return fn();
    });
  }
  function restoreSnapshot(record){
    clearEdge();
    source(editor, {commentSource:record.html});
    decorate(editor);
    editor.focus({preventScroll:true});
    restore(record.caret);
    carets?.restore(record.extra||[]);
    reveal();
  }
  function history(back) {
    if (queued) flush();
    const past = back ? undo : redo,
      future = back ? redo : undo;
    if (!past.length) return;
    const record = past.pop();
    future.push(snapshot());
    restoreSnapshot(record);
    before = null;
    lastKind = '';
    present = snapshot();
    reveal();
    onChange();
  }
  function replaceRange(prefix, suffix, { unwrap = null, selectBody = true } = {}) {
    const sel = selection(),
      r = rangeAt(editor, sel);
    if (!r) return;
    const start = capturePoint(r.startContainer, r.startOffset),
      end = capturePoint(r.endContainer, r.endOffset);
    if (unwrap) {
      const el = unwrap,
        pr = el.dataset.leafnoteMdPrefix,
        sf = el.dataset.leafnoteMdSuffix;
      const low = capturePoint(el, 0),
        high = capturePoint(el, el.childNodes.length);
      start.pos = Math.max(low.pos, start.pos - pr.length);
      end.pos = Math.min(high.pos - pr.length - sf.length, Math.max(low.pos, end.pos - pr.length));
      const a = el.firstChild,
        b = el.lastChild;
      a.remove();
      if (b !== a) b.remove();
      el.replaceWith(...el.childNodes);
      restore([start, end]);
      return;
    }
    const body = r.extractContents(),
      token = doc.createTextNode(prefix),
      tail = doc.createTextNode(suffix);
    const f = doc.createDocumentFragment();
    f.append(token, body, tail);
    r.insertNode(f);
    r.setStartAfter(token);
    r.setEndBefore(tail);
    if (!selectBody) r.collapse(false);
    sel.removeAllRanges();
    sel.addRange(r);
  }
  function applyInline(r, delimiter, kind) {
    let same = elementOf(r.commonAncestorContainer).closest('[data-leafnote-md-kind="' + kind + '"]');
    if (!same)
      for (const el of editor.querySelectorAll('[data-leafnote-md-kind="' + kind + '"]')) {
        if (!r.collapsed && r.toString() === el.textContent && r.intersectsNode(el)) {
          same = el;
          break;
        }
      }
    replaceRange(delimiter, delimiter, { unwrap: same });
  }
  function selectedRuns(r,kind) {
    const runs = [];
    if (r.collapsed) return runs;
    const walker = doc.createTreeWalker(editor, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode;
      if (
        !node.length ||
        !r.intersectsNode(node) ||
        node.parentElement.closest('pre,[data-leafnote-md-heading-token]')
      )
        continue;
      const start = r.startContainer === node ? r.startOffset : 0;
      const end = r.endContainer === node ? r.endOffset : node.length;
      if (end <= start) continue;
      const scope = node.parentElement.closest(blocks);
      let run = runs.at(-1);
      const styled=kind&&node.parentElement.closest('[data-leafnote-md-kind="'+kind+'"]');
      if (!run || run.scope !== scope || run.styled!==styled) {
        run = { scope, styled, range: doc.createRange() };
        run.range.setStart(node, start);
        runs.push(run);
      }
      run.range.setEnd(node, end);
    }
    return runs;
  }
  function inline(delimiter, kind) {
    return change(() => {
      addBoundaryParagraph();
      const sel = selection(),
        original = rangeAt(editor, sel);
      if (!original) return false;
      if (original.collapsed) {
        if (elementOf(original.startContainer).closest('pre,[data-leafnote-md-heading-token]')) return false;
        applyInline(original, delimiter, kind);
        return true;
      }
      const runs = selectedRuns(original,kind);
      const removing=runs.length>0 && runs.every(run=>run.styled);
      let first, last;
      for (const { range,styled } of runs.reverse()) {
        sel.removeAllRanges();
        sel.addRange(range);
        if(removing || !styled)applyInline(range, delimiter, kind);
        first = sel.getRangeAt(0).cloneRange();
        last ??= first.cloneRange();
      }
      if (first)
        sel.setBaseAndExtent(first.startContainer, first.startOffset, last.endContainer, last.endOffset);
      return !!first;
    });
  }
  function link(url) {
    return change(() => {
      addBoundaryParagraph();
      const sel = selection(),
        r = rangeAt(editor, sel);
      if (
        !r ||
        elementOf(r.commonAncestorContainer).closest('pre,[data-leafnote-md-heading-token]') ||
        selectedRuns(r).length > 1 ||
        Array.from(editor.querySelectorAll('pre')).some((pre) => r.intersectsNode(pre))
      )
        return;
      if (r.collapsed) {
        const label = doc.createTextNode(url);
        r.insertNode(label);
        selectNode(sel, label, true);
      }
      replaceRange('[', '](' + url.replace(/[\\()]/g, '\\$&') + ')');
    });
  }
  function read() {
    if (queued && !composing && !writing) flush();
    const raw = inlineSource(editor),
      result = render(raw);
    return { commentSource: html(raw), commentHtml: html(result), comment: text(result) };
  }
  editor.addEventListener(
    'paste',
    (event) => {
      const range = rangeAt(editor, selection());
      const heading = range && elementOf(range.startContainer).closest('[data-leafnote-md-heading]');
      const prefix = heading?.querySelector('[data-leafnote-md-heading-token]');
      if (
        !prefix ||
        !heading.contains(range.endContainer) ||
        !event.clipboardData ||
        offsetIn(heading, range.startContainer, range.startOffset) >= prefix.textContent.length
      )
        return;
      event.preventDefault();
      event.stopImmediatePropagation();
      plain = false;
      try {
        const text = event.clipboardData.getData('text/plain'),
          html = event.clipboardData.getData('text/html');
        const value = text || codeText(markdown.inlineSource(holder(doc, html)));
        markdown.validate({ comment: value, commentHtml: html });
        if (!value) return;
        change(() => {
          const saved = bookmark();
          unstyle(editor);
          restore(saved);
          doc.execCommand('insertText', false, value.replace(/\r\n?/g, '\n'));
        });
      } catch (error) {
        onError(error);
      }
    },
    true
  );
  editor.addEventListener('beforeinput', (e) => {
    if (e.defaultPrevented || writing) return;
    if (['historyRedo', 'historyUndo'].includes(e.inputType)) {
      e.preventDefault();
      history(e.inputType === 'historyUndo');
      return;
    }
    if (composing || e.isComposing) return;
    before = snapshot();
    if (edge?.node.isConnected && e.inputType.startsWith('insert')) {
      if (['insertParagraph', 'insertLineBreak'].includes(e.inputType)) {
        e.preventDefault();
        change(addBoundaryParagraph);
        return;
      }
      addBoundaryParagraph();
    }
    const r = rangeAt(editor, selection());
    if (e.inputType === 'insertText' && r && !r.collapsed && pairs.has(e.data)) {
      e.preventDefault();
      change(() => replaceRange(e.data, pairs.get(e.data)));
    }
  });
  editor.addEventListener('input', (e) => {
    if (!writing && !composing) schedule(e.inputType);
  });
  editor.addEventListener('compositionstart', () => {
    if (queued) flush();
    before = snapshot();
    composing = true;
    addBoundaryParagraph();
  });
  editor.addEventListener('compositionend', (event) => {
    composing = false;
    // Chromium owns the provisional string at the primary caret. Install its
    // final text once, at every original position, as a single history step.
    if(before?.extra.length){
      const record=before;before=null;queued='';
      restoreSnapshot(record);
      if(event.data)carets.insert(event.data);
      return;
    }
    schedule('composition');
  });
  editor.addEventListener('focusin', reveal);
  editor.addEventListener('focusout', () => {
    plain = false;
    reveal();
  });
  editor.addEventListener('pointerdown', () => {
    lastKind = '';
    clearEdge();
  });
  editor.addEventListener(
    'keydown',
    (e) => {
      if (e.isComposing || composing) return;
      const key = e.key.toLowerCase(),
        mod = e.ctrlKey || e.metaKey;
      if (key === 'enter' && !mod && !e.altKey && edge) {
        e.preventDefault();
        e.stopImmediatePropagation();
        change(addBoundaryParagraph);
        return;
      }
      if (/^(?:arrow|home|end|page)/.test(key)) {
        lastKind = '';
        clearEdge();
      }
      if (!mod || e.altKey) return;
      if (key === 'v') {
        plain = e.shiftKey;
        return;
      }
      if (!['y', 'z', 'b', 'i'].includes(key)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (key === 'b' || key === 'i') inline(key === 'b' ? '**' : '*', key === 'b' ? 'strong' : 'em');
      else history(key === 'z' && !e.shiftKey);
    },
    true
  );
  for (const type of ['copy', 'cut'])
    editor.addEventListener(type, (e) => {
      if (e.defaultPrevented || !e.clipboardData || composing) return;
      const r = rangeAt(editor, selection()),
        block = clipboardBlock();
      if (!r || (!block && r.collapsed)) return;
      try {
        const copied = r.cloneRange();
        if (block) copied.selectNode(block);
        const out = markdown.clipboard(copied.cloneContents());
        e.preventDefault();
        e.clipboardData.setData('text/plain', out.text);
        e.clipboardData.setData('text/html', out.html);
        e.clipboardData.setData(markdown.clipboardType, JSON.stringify({ version: 1, source: out.source }));
        if (type === 'cut')
          change(() => {
            copied.deleteContents();
            const sel = selection();
            sel.removeAllRanges();
            sel.addRange(copied);
          });
      } catch (error) {
        e.preventDefault();
        onError(error);
      }
    });
  tree.addEventListener('scroll', showEdge, true);
  globalThis.addEventListener('resize', showEdge);
  return {
    capturePoint,position,bookmark,restore,
    setCarets(value){carets=value;},
    get composing(){return composing;},
    get writing(){return writing;},
    read,
    change,
    native,
    reveal,
    link,
    inline,
    blockEdge,
    atBlockEdge: () => Boolean(edge?.node.isConnected),
    changed: () => schedule('command'),
    consumePlainPaste() {
      const result = plain;
      plain = false;
      return result;
    },
    destroy() {
      dead = true;
      indicator?.remove();
      tree.removeEventListener('scroll', showEdge, true);
      globalThis.removeEventListener('resize', showEdge);
    }
  };
}
globalThis.LeafMarkdownEditor = { attach };
