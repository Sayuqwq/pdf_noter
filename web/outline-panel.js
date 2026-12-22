import {currentOutlineSection} from './outline-position.js';
import {bindOutlineWidth} from './outline-width.js';

export function createOutlinePanel({onNavigate, onLayoutChange, onExpandedChange, onPinnedChange, onWidthChange, beginPinnedResize}) {
  const area = document.querySelector('#document-area');
  const panel = document.querySelector('#outline-panel');
  const button = document.querySelector('#outline-button');
  const pin = document.querySelector('#outline-pin');
  const close = document.querySelector('#outline-close');
  const locate = document.querySelector('#outline-locate');
  const collapseAll = document.querySelector('#outline-collapse-all');
  const expandAll = document.querySelector('#outline-expand-all');
  const tree = document.querySelector('#outline-tree');
  const preference = 'pdf-noter-outline-pinned';
  let pinned = false;
  try { pinned = localStorage.getItem(preference) === 'true'; } catch (_) { /* Storage is optional. */ }
  let isOpen = false, immersive = false, documentId = null, nodes = [], flatNodes = [], branches = [], expanded = new Set(), pageIndex = 0;
  // Recents hides the panel temporarily. On first open, use the saved pin preference.
  let reopenPinnedAfterHome = true;
  let visibleNodes = new Map(), highlighted = null, positionY = 0, positionTolerance = 1e-7, selectedTarget = null;
  const width=bindOutlineWidth({area,panel,beginLayout:()=>pinned&&isOpen&&!immersive?beginPinnedResize?.():null,
    save:value=>onWidthChange?.(value)});

  function layout(change) {
    if (onLayoutChange) onLayoutChange(change); else change();
  }
  function syncLayout() {
    area.classList.toggle('outline-pinned', isOpen && pinned && !immersive);
    panel.classList.toggle('pinned', pinned);
    panel.hidden = !isOpen || immersive;
    button.setAttribute('aria-expanded', String(isOpen && !immersive));
    pin.setAttribute('aria-pressed', String(pinned));
    pin.title = pinned ? '取消固定目录' : '固定目录';
    pin.setAttribute('aria-label',pin.title);
  }
  function setOpen(value) {
    if (value === isOpen || (value && documentId == null)) return;
    width.cancel();
    layout(() => { isOpen = value; syncLayout(); });
  }
  function setPinned(value) {
    if (pinned === value) return;
    width.cancel();
    layout(() => { pinned = value; syncLayout(); });
    try { localStorage.setItem(preference, String(pinned)); } catch (_) { /* Storage is optional. */ }
    onPinnedChange?.(pinned);
  }
  function build(items) {
    const roots = [], stack = [];
    flatNodes = [];
    for (const item of items || []) {
      const level = Math.max(1, Number(item.level) || 1);
      const node = { ...item, key: String(item.id), level, children: [], parent: null };
      while (stack.length && stack[stack.length - 1].level >= level) stack.pop();
      if (stack.length) { node.parent = stack[stack.length - 1]; node.parent.children.push(node); }
      else roots.push(node);
      flatNodes.push(node);
      stack.push(node);
    }
    branches = flatNodes.filter(node => node.children.length);
    return roots;
  }
  function currentNode() {
    return flatNodes.find(node => node.key === selectedTarget) || currentOutlineSection(flatNodes, pageIndex, positionY, positionTolerance);
  }
  function updateCurrent() {
    const current = currentNode(), next = visibleNodes.get(current?.key)?.group;
    if (highlighted !== next) {
      highlighted?.classList.remove('current');
      highlighted?.removeAttribute('aria-current');
      next?.classList.add('current');
      next?.setAttribute('aria-current', 'location');
      highlighted = next;
    }
    locate.disabled = documentId == null || !current;
    collapseAll.disabled = documentId == null || !branches.some(node => expanded.has(node.key));
    expandAll.disabled = documentId == null || branches.every(node => expanded.has(node.key));
  }
  function notifyExpanded() { onExpandedChange?.([...expanded]); }
  function toggle(node) {
    if (expanded.has(node.key)) expanded.delete(node.key); else expanded.add(node.key);
    notifyExpanded(); render();
  }
  function listAnchor() {
    const bounds = tree.getBoundingClientRect(), scale = bounds.height / tree.offsetHeight;
    if (!scale || !Number.isFinite(scale)) return null;
    for (const [key, {row}] of visibleNodes) {
      const box = row.getBoundingClientRect();
      if (box.bottom > bounds.top && box.top < bounds.bottom) return {key, offset:(box.top-bounds.top)/scale};
    }
    return null;
  }
  function render(preserveScroll = true) {
    const anchor = preserveScroll ? listAnchor() : null, scrollTop = tree.scrollTop;
    const focused = document.activeElement;
    const focusKey = focused?.closest('.outline-node')?.dataset.outlineId;
    const focusClass = focused?.classList.contains('outline-expand') ? '.outline-expand' : '.outline-title';
    visibleNodes = new Map();highlighted = null;
    tree.replaceChildren();
    if (!nodes.length) { const empty = document.createElement('p'); empty.className = 'outline-empty'; empty.textContent = '此 PDF 没有目录'; tree.append(empty);updateCurrent(); return; }
    function add(items, container, depth) {
      for (const node of items) {
        const group = document.createElement('div'); group.className = 'outline-node'; group.setAttribute('role', 'treeitem'); group.setAttribute('aria-level', String(depth)); group.dataset.outlineId = node.key;
        if (node.children.length) group.setAttribute('aria-expanded', String(expanded.has(node.key)));
        const row = document.createElement('div'); row.className = 'outline-row'; row.style.setProperty('--outline-depth', depth - 1);
        visibleNodes.set(node.key, {group, row});
        if (node.children.length) {
          const arrow = document.createElement('button'); arrow.type = 'button'; arrow.className = 'outline-expand'; arrow.textContent = expanded.has(node.key) ? '▾' : '▸'; arrow.setAttribute('aria-label', `${expanded.has(node.key) ? '折叠' : '展开'} ${node.title || '目录项'}`); arrow.addEventListener('click', () => toggle(node)); row.append(arrow);
        } else { const spacer = document.createElement('span'); spacer.className = 'outline-expand-spacer'; row.append(spacer); }
        const title = document.createElement('button'); title.type = 'button'; title.className = 'outline-title'; title.textContent = node.title || '未命名';
        title.addEventListener('click', () => {
          if (Number.isInteger(node.pageIndex) && node.pageIndex >= 0) onNavigate(node);
          else if (node.children.length) toggle(node);
        });
        row.append(title);
        if (Number.isInteger(node.pageIndex) && node.pageIndex >= 0) { const page = document.createElement('span'); page.className = 'outline-page'; page.textContent = String(node.pageIndex + 1); page.setAttribute('aria-label', `第 ${node.pageIndex + 1} 页`); row.append(page); }
        group.append(row);
        if (node.children.length && expanded.has(node.key)) { const children = document.createElement('div'); children.setAttribute('role', 'group'); add(node.children, children, depth + 1); group.append(children); }
        container.append(group);
      }
    }
    const content = document.createDocumentFragment();
    add(nodes, content, 1);tree.append(content);
    updateCurrent();
    tree.scrollTop = preserveScroll ? scrollTop : 0;
    const anchorRow = visibleNodes.get(anchor?.key)?.row;
    if (anchorRow) {
      const bounds = tree.getBoundingClientRect(), scale = bounds.height / tree.offsetHeight;
      if (scale) tree.scrollTop += (anchorRow.getBoundingClientRect().top-bounds.top)/scale-anchor.offset;
    }
    if (focusKey && visibleNodes.has(focusKey)) {
      visibleNodes.get(focusKey).row.querySelector(focusClass)?.focus({preventScroll:true});
    }
  }
  locate.addEventListener('click', () => {
    const current = currentNode();if (documentId == null || !current) return;
    let changed = false;
    for (let parent=current.parent;parent;parent=parent.parent) {
      if (!expanded.has(parent.key)) {expanded.add(parent.key);changed=true;}
    }
    if (changed) {notifyExpanded();render(false);}
    const row = visibleNodes.get(current.key)?.row;if (!row) return;
    const bounds=tree.getBoundingClientRect(), item=row.getBoundingClientRect(), scale=bounds.height/tree.offsetHeight;
    if (scale) tree.scrollTo({top:tree.scrollTop+(item.top+item.height/2-bounds.top-bounds.height/2)/scale,behavior:'instant'});
  });
  collapseAll.addEventListener('click', () => {
    if (collapseAll.disabled) return;
    expanded.clear();notifyExpanded();render(false);
  });
  expandAll.addEventListener('click', () => {
    if (expandAll.disabled) return;
    expanded = new Set(branches.map(node => node.key));notifyExpanded();render();
  });
  button.addEventListener('click', () => setOpen(!isOpen));
  pin.addEventListener('click', () => setPinned(!pinned));
  close.addEventListener('click', () => setOpen(false));
  window.addEventListener('pointerdown', event => {
    if(event.button!==0||immersive||!isOpen||pinned||panel.contains(event.target)||button.contains(event.target))return;
    // Picking a link destination consumes the canvas clicks and keeps the
    // outline available for navigation throughout the gesture.
    if(event.target.closest('#canvas-viewport[data-link-creation],#canvas-viewport[data-relink-source]'))return;
    setOpen(false);
  },true);
  document.addEventListener('keydown', event => { if (!immersive && event.key === 'Escape' && isOpen && !pinned) { setOpen(false); button.focus(); } });
  syncLayout();
  updateCurrent();
  return {
    showDocument(id, items, expandedIds) {
      const fromHome = documentId == null;
      if(id!==documentId)width.cancel();
      documentId = id;nodes = build(items);
      const valid = new Set(branches.map(node => node.key));
      expanded = new Set((expandedIds || []).map(String).filter(key => valid.has(key)));
      pageIndex = 0;positionY = 0;positionTolerance = 1e-7;selectedTarget = null;button.disabled = false;render(false);
      if (fromHome && pinned && reopenPinnedAfterHome) setOpen(true);
    },
    hide() {
      if (documentId != null) reopenPinnedAfterHome = isOpen;
      setOpen(false); documentId = null; button.disabled = true; updateCurrent();
    },
    setPosition(value, y = 0, targetId = null, tolerance = 1e-7) {
      if (!Number.isInteger(value) || value < 0) return;
      pageIndex = value;positionY = Number.isFinite(y) ? Math.max(0, Math.min(1, y)) : 0;
      positionTolerance = Number.isFinite(tolerance) ? Math.max(0,tolerance) : 1e-7;
      selectedTarget = targetId === null ? null : String(targetId);
      updateCurrent();
    },
    getExpanded() { return [...expanded]; },
    setPinned,
    setWidth:width.set,
    cancelResize:width.cancel,
    setImmersive(value) { width.cancel();immersive=!!value;syncLayout(); },
    get isOpen() { return isOpen; },
    get pinned() { return pinned; }
  };
}
