import {enableTabReordering} from './tab-order.js';
import {recentCovers} from './recent-covers.js';
import {uiText,languageInfo} from './ui-language.js';

export function createDocumentShell({onHome, onActivate, onSave, onClose, onRelink, onReorder}) {
  const tabs = document.querySelector('#document-tabs');
  const home = document.querySelector('#home-tab');
  const recent = document.querySelector('#recent-page');
  const covers = recentCovers(recent);
  const workspace = document.querySelector('#workspace');
  const list = document.querySelector('#document-list');
  const search = document.querySelector('#recent-search');
  let documents = [], openIds = new Set();
  const rows = new Map();
  let lastTabs=null;
  let anonymousMode=true; // Hide names until the saved preference has loaded.
  enableTabReordering(tabs,onReorder);

  home.addEventListener('click', () => onHome());
  // Keep the editor caret in place when a file action is invoked on another tab.
  tabs.addEventListener('mousedown', event => {
    if (event.button === 2 && event.target.closest('.pdf-tab')) event.preventDefault();
  });
  tabs.addEventListener('keydown', event => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    const items = [...tabs.querySelectorAll('[role="tab"]')];
    const index = items.indexOf(document.activeElement);
    if (index < 0) return;
    event.preventDefault();
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 :
      (index + (event.key === 'ArrowRight' ? 1 : -1) + items.length) % items.length;
    items[next].focus();
  });

  function renderTabs(entries, activeId) {
    lastTabs={entries,activeId};
    const wanted = new Set(entries.map(entry => String(entry.id)));
    const changed=wanted.size!==openIds.size || [...wanted].some(id=>!openIds.has(id));
    openIds=wanted;if(changed && !recent.hidden)renderRecent();
    for (const item of tabs.querySelectorAll('.pdf-tab')) {
      if (!wanted.has(item.dataset.id)) item.remove();
    }
    home.classList.toggle('active', activeId == null);
    home.setAttribute('aria-selected', String(activeId == null));
    home.tabIndex = activeId == null ? 0 : -1;
    const active = entries.find(entry => activeId != null && String(entry.id) === String(activeId));
    const title = !active ? uiText('最近打开的 PDF · 页笺 PDF') :
      anonymousMode ? uiText('页笺 PDF') : uiText('{0} · 页笺 PDF', active.name || uiText('未命名 PDF'));
    if (document.title !== title) document.title = title;
    let previous=home;
    for (const [index, entry] of entries.entries()) {
      const id = String(entry.id);
      let item = [...tabs.querySelectorAll('.pdf-tab')].find(node => node.dataset.id === id);
      if (!item) {
        item = document.createElement('div'); item.className = 'pdf-tab'; item.dataset.id = id;
        const tab = document.createElement('button'); tab.className = 'document-tab'; tab.type = 'button'; tab.setAttribute('role', 'tab');
        tab.setAttribute('aria-haspopup', 'menu');
        tab.innerHTML = '<span class="tab-name"></span><span class="tab-status"></span>';
        tab.addEventListener('click', event => {
          if(event.detail===2)onSave(entry.id);
          else if(event.detail<2)onActivate(entry.id);
        });
        const close = document.createElement('button'); close.className = 'tab-close'; close.type = 'button'; close.textContent = '×';
        close.addEventListener('click', () => onClose(entry.id));
        item.append(tab, close); tabs.append(item);
      }
      if(previous.nextElementSibling!==item)previous.after(item);
      previous=item;
      const tab = item.querySelector('[role="tab"]');
      const selected = String(activeId) === id && activeId != null;
      tab.classList.toggle('active', selected); tab.setAttribute('aria-selected', String(selected)); tab.tabIndex = selected ? 0 : -1;
      const label = anonymousMode ? 'PDF ' + (index + 1) : entry.name || uiText('未命名 PDF');
      tab.querySelector('.tab-name').textContent = anonymousMode ? '' : label;
      if (anonymousMode) tab.removeAttribute('title');
      else tab.title = entry.sourcePath || entry.name || '';
      const statuses = [entry.conflict && '冲突', entry.saving && '保存中', entry.dirty && '未保存'].filter(Boolean);
      const badge = tab.querySelector('.tab-status'); badge.textContent = statuses.map(s=>uiText(s)).join(' · '); badge.hidden = !statuses.length;
      badge.classList.toggle('conflict', !!entry.conflict);
      if (anonymousMode) tab.setAttribute('aria-label', [label, badge.textContent].filter(Boolean).join(' · '));
      else tab.removeAttribute('aria-label');
      item.querySelector('.tab-close').setAttribute('aria-label', uiText('关闭 {0}', label));
    }
  }

  function createRecentRow(doc, missing) {
    const row = document.createElement('div'); row.className = 'recent-row'; row.dataset.id = doc.id;
    const open = document.createElement('button'); open.type = 'button'; open.className = 'recent-row-open';
    open.setAttribute('aria-haspopup', 'menu');
    const name = document.createElement('strong'), path = document.createElement('span'); path.className = 'recent-path';
    const meta = document.createElement('span'); meta.className = 'recent-meta'; meta.translate = false;
    const image = covers.watch(doc);
    open.append(image, name, path, meta);
    open.addEventListener('click', () => missing ? onRelink(doc) : onActivate(doc.id));
    row.append(open);
    if (missing) {
      const relink = document.createElement('button'); relink.type = 'button'; relink.className = 'quiet-button';
      relink.textContent = '重新定位'; relink.addEventListener('click', () => onRelink(doc)); row.append(relink);
    }
    let status;
    function update(next, force = false) {
      const previous = doc;
      doc = next;
      const nextStatus = missing ? '文件缺失' : openIds.has(doc.id) || openIds.has(String(doc.id)) ? '已打开' : '未打开';
      if (force || !status || previous.name !== doc.name) name.textContent = doc.name || uiText('未命名 PDF');
      if (force || !status || previous.sourcePath !== doc.sourcePath) path.textContent = doc.sourcePath || uiText('原文件路径不可用');
      if (!force && status === nextStatus && previous.pageCount === doc.pageCount && previous.lastOpenedAt === doc.lastOpenedAt) return;
      status = nextStatus;
      const date = doc.lastOpenedAt, parsed = date ? new Date(date) : null;
      const dateText = parsed && !Number.isNaN(parsed.getTime()) ? parsed.toLocaleString(languageInfo().language) : (date || uiText('尚未记录打开时间'));
      meta.textContent = uiText('{0} 页 · {1} · {2}',doc.pageCount ?? '—',dateText,uiText(status));
    }
    return {row, image, missing, revision:doc.coverRevision, update};
  }

  // Home shows the cached index immediately, then receives the fresh index.
  // Keep the visible covers, focus and unchanged labels across both passes.
  function renderRecent(force = false) {
    const query = search.value.trim().toLocaleLowerCase();
    const filtered = documents.filter(doc => `${doc.name || ''} ${doc.sourcePath || ''}`.toLocaleLowerCase().includes(query));
    const focusedRow = document.activeElement?.closest('.recent-row');
    const focusIndex = focusedRow ? [...list.children].indexOf(focusedRow) : -1;
    const wanted = new Map(filtered.map(doc => [doc.id, doc]));
    for (const [id, entry] of rows) {
      const doc = wanted.get(id);
      if (doc && entry.missing === !!(doc.missing || doc.needsRelink) && entry.revision === doc.coverRevision) continue;
      covers.unwatch(entry.image);
      entry.row.remove();
      rows.delete(id);
    }
    list.querySelector('.empty-list')?.remove();
    let cursor = list.firstElementChild;
    for (const doc of filtered) {
      let entry = rows.get(doc.id);
      if (!entry) {
        entry = createRecentRow(doc, !!(doc.missing || doc.needsRelink));
        rows.set(doc.id, entry);
      }
      entry.update(doc, force);
      if (entry.row !== cursor) list.insertBefore(entry.row, cursor);
      cursor = entry.row.nextElementSibling;
    }
    if (!filtered.length) {
      const empty = document.createElement('div'); empty.className = 'empty-list';
      empty.textContent = query ? '没有找到匹配的 PDF。' : '这里会保留打开过的 PDF，以及与它们相连的笔记。'; list.append(empty);
    }
    if (focusIndex >= 0) {
      const row = list.querySelector(`[data-id="${CSS.escape(focusedRow.dataset.id)}"]`) || list.children[Math.min(focusIndex, filtered.length - 1)];
      (row?.querySelector('.recent-row-open') || search).focus({preventScroll:true});
    }
  }
  function refreshRecent(nextDocuments, nextOpenIds) {
    documents = nextDocuments || []; openIds = new Set(nextOpenIds || []); renderRecent();
  }
  search.addEventListener('input', () => renderRecent());
  document.addEventListener('pdf-noter-language',()=>{
    if(lastTabs)renderTabs(lastTabs.entries,lastTabs.activeId);
    renderRecent(true);
  });
  return {
    renderTabs,
    setAnonymousMode(enabled) {
      anonymousMode = enabled;
      tabs.classList.toggle('anonymous', enabled);
      if (lastTabs) renderTabs(lastTabs.entries, lastTabs.activeId);
    },
    refreshRecent,
    showHome(nextDocuments, nextOpenIds) {
      refreshRecent(nextDocuments, nextOpenIds);
      if (recent.hidden) {
        recent.hidden = false;
        for (const {image} of rows.values()) covers.resume(image);
      }
      workspace.hidden = true;
      document.querySelectorAll('[data-document-only]').forEach(node => { node.hidden = true; });
    },
    showDocument() { recent.hidden = true; covers.reset(); workspace.hidden = false; document.querySelectorAll('[data-document-only]').forEach(node => { node.hidden = false; }); }
  };
}
