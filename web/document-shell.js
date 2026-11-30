import {enableTabReordering} from './tab-order.js';
import {recentCovers} from './recent-covers.js';
import {uiText,languageInfo} from './ui-language.js';

export function createDocumentShell({onHome, onActivate, onClose, onRelink, onReorder}) {
  const tabs = document.querySelector('#document-tabs');
  const home = document.querySelector('#home-tab');
  const recent = document.querySelector('#recent-page');
  const covers = recentCovers(recent);
  const workspace = document.querySelector('#workspace');
  const list = document.querySelector('#document-list');
  const search = document.querySelector('#recent-search');
  let documents = [], openIds = new Set();
  let lastTabs=null, recentLabels=[];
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
    let previous=home;
    for (const entry of entries) {
      const id = String(entry.id);
      let item = [...tabs.querySelectorAll('.pdf-tab')].find(node => node.dataset.id === id);
      if (!item) {
        item = document.createElement('div'); item.className = 'pdf-tab'; item.dataset.id = id;
        const tab = document.createElement('button'); tab.className = 'document-tab'; tab.type = 'button'; tab.setAttribute('role', 'tab');
        tab.setAttribute('aria-haspopup', 'menu');
        tab.innerHTML = '<span class="tab-name"></span><span class="tab-status"></span>';
        tab.addEventListener('click', () => onActivate(entry.id));
        const close = document.createElement('button'); close.className = 'tab-close'; close.type = 'button'; close.textContent = '×';
        close.addEventListener('click', () => onClose(entry.id));
        item.append(tab, close); tabs.append(item);
      }
      if(previous.nextElementSibling!==item)previous.after(item);
      previous=item;
      const tab = item.querySelector('[role="tab"]');
      const selected = String(activeId) === id && activeId != null;
      tab.classList.toggle('active', selected); tab.setAttribute('aria-selected', String(selected)); tab.tabIndex = selected ? 0 : -1;
      tab.querySelector('.tab-name').textContent = entry.name || uiText('未命名 PDF');
      tab.title = entry.sourcePath || entry.name || '';
      const statuses = [entry.conflict && '冲突', entry.saving && '保存中', entry.dirty && '未保存'].filter(Boolean);
      const badge = tab.querySelector('.tab-status'); badge.textContent = statuses.map(s=>uiText(s)).join(' · '); badge.hidden = !statuses.length;
      badge.classList.toggle('conflict', !!entry.conflict);
      item.querySelector('.tab-close').setAttribute('aria-label', uiText('关闭 {0}',entry.name || 'PDF'));
    }
  }

  function renderRecent() {
    covers.reset();
    recentLabels=[];
    const query = search.value.trim().toLocaleLowerCase();
    const filtered = documents.filter(doc => `${doc.name || ''} ${doc.sourcePath || ''}`.toLocaleLowerCase().includes(query));
    const focusedRow = document.activeElement?.closest('.recent-row');
    const focusIndex = focusedRow ? [...list.children].indexOf(focusedRow) : -1;
    list.replaceChildren();
    for (const doc of filtered) {
      const row = document.createElement('div'); row.className = 'recent-row'; row.dataset.id = doc.id;
      const open = document.createElement('button'); open.type = 'button'; open.className = 'recent-row-open';
      open.setAttribute('aria-haspopup', 'menu');
      const name = document.createElement('strong'),path = document.createElement('span'); path.className = 'recent-path';
      const meta = document.createElement('span'); meta.className = 'recent-meta';
      const date = doc.lastOpenedAt;
      const parsed = date ? new Date(date) : null;
      const missing = doc.missing || doc.needsRelink;
      meta.translate=false;
      const update=()=>{
        name.textContent=doc.name||uiText('未命名 PDF');
        path.textContent=doc.sourcePath||uiText('原文件路径不可用');
        const dateText=parsed&&!Number.isNaN(parsed.getTime())?parsed.toLocaleString(languageInfo().language):(date||uiText('尚未记录打开时间'));
        const status=missing?'文件缺失':openIds.has(doc.id)||openIds.has(String(doc.id))?'已打开':'未打开';
        meta.textContent=uiText('{0} 页 · {1} · {2}',doc.pageCount??'—',dateText,uiText(status));
      };
      update();recentLabels.push(update);
      open.append(covers.watch(doc), name, path, meta); open.addEventListener('click', () => missing ? onRelink(doc) : onActivate(doc.id));
      row.append(open);
      if (missing) {
        const relink = document.createElement('button'); relink.type = 'button'; relink.className = 'quiet-button'; relink.textContent = '重新定位'; relink.addEventListener('click', () => onRelink(doc)); row.append(relink);
      }
      list.append(row);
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
  search.addEventListener('input', renderRecent);
  document.addEventListener('pdf-noter-language',()=>{
    if(lastTabs)renderTabs(lastTabs.entries,lastTabs.activeId);
    for(const update of recentLabels)update();
  });
  return {
    renderTabs,
    refreshRecent,
    showHome(nextDocuments, nextOpenIds) { refreshRecent(nextDocuments, nextOpenIds); recent.hidden = false; workspace.hidden = true; document.querySelectorAll('[data-document-only]').forEach(node => { node.hidden = true; }); },
    showDocument() { recent.hidden = true; covers.reset(); workspace.hidden = false; document.querySelectorAll('[data-document-only]').forEach(node => { node.hidden = false; }); }
  };
}
