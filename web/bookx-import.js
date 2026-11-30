// BookxNote migration is explicitly started and each converted document is
// delivered once to the host. The host owns document history and persistence.
export function createBookxImport({api, pick, onDocument, onError = () => {}, beforeOpen = () => true}) {
  const dialog = document.createElement('dialog');
  dialog.className = 'bookx-import';
  dialog.setAttribute('aria-labelledby', 'bookx-import-title');
  const make = (tag, text, cls) => {
    const el = document.createElement(tag);
    if (text != null) el.textContent = text;
    if (cls) el.className = cls;
    return el;
  };
  const heading = make('h2', '导入 BookxNote 笔记'); heading.id = 'bookx-import-title';
  const intro = make('p', '选择 BookxNote 笔记目录，迁移结果会加入对应 PDF 的当前会话。');
  const pathLabel = make('label', '笔记目录路径');
  const path = make('input'); path.type = 'text'; path.autocomplete = 'off'; path.placeholder = '输入目录路径';
  pathLabel.append(path);
  const actions = make('div', null, 'bookx-actions');
  const choose = make('button', '选择笔记目录');
  const start = make('button', '开始迁移');
  const cancel = make('button', '取消迁移');
  const close = make('button', '关闭');
  const download = make('button', '下载 JSON 报告');
  for (const button of [choose, start, cancel, close, download]) button.type = 'button';
  actions.append(choose, start, cancel, close, download);
  const status = make('p', '尚未开始迁移。', 'bookx-status'); status.setAttribute('role', 'status');
  const summary = make('p', '', 'bookx-summary');
  const messages = make('div', null, 'bookx-messages');
  const entries = make('div', null, 'bookx-entries');
  dialog.append(heading, intro, pathLabel, actions, status, summary, messages, entries);
  document.body.append(dialog);

  let snapshot = null, jobId = null, active = false, busy = false, cancelled = false;
  let opening = false, generation = 0, timer = null, failure = '', startUncertain = false;
  const delivered = new Map();
  const issuePages = new Map();
  const post = (url, body) => api(url, {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body)});
  const base = () => `/api/bookx/imports/${encodeURIComponent(jobId)}`;
  const showError = error => {
    failure = error?.message || String(error);
    try { onError(error); } catch (_) { /* reporting must not break the job */ }
    render();
  };
  const jobError = error => {
    if (error?.status === 404) {
      active = false; cancelled = false; clearTimeout(timer);
      failure = '迁移任务已失效，可重新开始';
      render();
    } else showError(error);
  };
  const issueText = issue => typeof issue === 'string' ? issue : String(issue?.message ?? '未知问题');
  function issueList(issues, key) {
    const details = make('details', null, 'bookx-issues');
    const title = make('summary', `${issues.length} 条问题`);
    details.append(title);
    const saved = issuePages.get(key) || {open:false, limit:50};
    details.open = saved.open;
    const fill = () => {
      const list = make('ul');
      list.append(...issues.slice(0, saved.limit).map(i => make('li', issueText(i))));
      const children = [title, list];
      if (issues.length > saved.limit) {
        const more = make('button', `显示更多（剩余 ${issues.length - saved.limit} 条）`);
        more.type = 'button'; more.addEventListener('click', () => { saved.limit += 50; fill(); });
        children.push(more);
      }
      details.replaceChildren(...children);
    };
    details.addEventListener('toggle', () => { saved.open = details.open; issuePages.set(key, saved); if (details.open && details.children.length === 1) fill(); });
    if (saved.open) fill();
    return details;
  }
  function render() {
    const rows = Array.isArray(snapshot?.entries) ? snapshot.entries : [];
    choose.disabled = active || busy || startUncertain;
    start.disabled = active || busy || startUncertain || !path.value.trim();
    path.disabled = active || busy || startUncertain;
    cancel.disabled = !active || cancelled;
    close.disabled = false;
    download.disabled = !snapshot && !failure;
    const state = {scanning:'正在扫描目录', running:'正在转换笔记', waiting:'等待处理缺失的 PDF', complete:'迁移完成', cancelled:'迁移已取消'};
    let label = snapshot ? (state[snapshot.status] || '正在迁移') : '尚未开始迁移。';
    if (snapshot?.status === 'complete' && ([...delivered.values()].some(item => item.error) || rows.some(row => row.status === 'failed'))) label = '迁移结束，部分文档处理失败';
    else if (snapshot?.status === 'complete' && ((snapshot.issues || []).length || rows.some(row => (row.issues || []).length) || [...delivered.values()].some(item => (item.issues || []).length))) label = '迁移结束，请查看报告';
    if (active && snapshot?.status === 'complete') label = '正在加入已转换的文档';
    if (cancelled && active) label = '正在取消迁移';
    if (failure) label += `；${failure}`;
    status.textContent = label;
    const done = [...delivered.values()].filter(item => !item.error);
    const failed = [...delivered.values()].filter(item => item.error);
    summary.textContent = rows.length ? `共 ${rows.length} 个文档；已处理 ${done.length}，加入 ${done.reduce((n, x) => n + (Number(x.added) || 0), 0)}，跳过 ${done.reduce((n, x) => n + (Number(x.skipped) || 0), 0)}，加入失败 ${failed.length}。` : '';
    messages.replaceChildren(...((snapshot?.issues || []).length ? [issueList(snapshot.issues, 'global')] : []));
    const statusNames = {pending:'等待中', converting:'转换中', ready:'待加入', missing:'找不到 PDF', failed:'转换失败', skipped:'已跳过', cancelled:'已取消'};
    entries.replaceChildren(...rows.map(entry => {
      const row = make('section', null, 'bookx-entry');
      const title = make('strong', entry.name || entry.pdfPath || String(entry.id));
      const result = delivered.get(String(entry.id));
      const rowStatus = result ? (result.error ? `加入失败：${result.error}` : `已加入 ${Number(result.added) || 0}，跳过 ${Number(result.skipped) || 0}${result.changed ? '，有更改' : ''}`) : (statusNames[entry.status] || String(entry.status));
      row.append(title, make('span', rowStatus, 'bookx-entry-status'));
      if (entry.pdfPath) row.append(make('p', entry.pdfPath, 'bookx-entry-path'));
      const issues = [...(entry.issues || []), ...(result?.issues || [])];
      if (issues.length) row.append(issueList(issues, `entry:${entry.id}`));
      if (entry.status === 'missing' && active && !cancelled) {
        const locate = make('button', '重新定位'); locate.type = 'button'; locate.disabled = busy;
        locate.addEventListener('click', () => resolveMissing(entry));
        const skip = make('button', '跳过'); skip.type = 'button'; skip.disabled = busy;
        skip.addEventListener('click', () => performAction('skip', {entryId:entry.id}));
        row.append(locate, skip);
      }
      return row;
    }));
  }
  function schedule() {
    clearTimeout(timer);
    if (active) timer = setTimeout(poll, 350);
  }
  async function processSnapshot(value, token) {
    if (token !== generation || !value || !Array.isArray(value.entries)) throw new Error('迁移状态响应无效');
    snapshot = value;
    render();
    for (const entry of value.entries) {
      const id = String(entry.id);
      if (cancelled || token !== generation) break;
      if (entry.status !== 'ready' || delivered.has(id)) continue;
      // Mark before awaiting: no response or callback failure may replay a write.
      delivered.set(id, {error:'正在加入文档'}); render();
      try {
        const payload = await api(`${base()}/entries/${encodeURIComponent(entry.id)}`);
        if (cancelled || token !== generation) { delivered.delete(id); break; }
        const result = await onDocument(payload, {jobId, entryId:entry.id});
        if (!result || typeof result !== 'object') throw new Error('文档加入结果无效');
        delivered.set(id, {added:result.added, skipped:result.skipped, changed:result.changed, issues:[...(payload.issues || []), ...(result.issues || [])]});
      } catch (error) {
        delivered.set(id, {error:error?.message || String(error)});
        try { onError(error); } catch (_) {}
      }
      render();
    }
    if (token !== generation) return;
    if (value.status === 'complete' || value.status === 'cancelled') active = false;
    render();
  }
  async function poll() {
    if (!active || busy || !jobId) return schedule();
    busy = true; const token = generation;
    try { await processSnapshot(await api(base()), token); failure = ''; }
    catch (error) { jobError(error); }
    finally { busy = false; render(); schedule(); }
  }
  async function begin() {
    if (active || busy || startUncertain || !path.value.trim()) return;
    busy = true; active = true; cancelled = false; failure = ''; snapshot = null; jobId = null; delivered.clear(); issuePages.clear();
    const token = ++generation; render();
    try {
      const result = await post('/api/bookx/imports', {path:path.value.trim()});
      if (!result?.id) throw new Error('创建任务的响应缺少任务 ID，无法确认是否已创建');
      jobId = result.id;
      await processSnapshot(result, token);
    } catch (error) {
      if (!jobId) { active = false; startUncertain = !(error?.status >= 400 && error.status < 500 && error.status !== 408); }
      showError(error);
    } finally { busy = false; render(); schedule(); }
  }
  async function performAction(action, body) {
    if (!active || busy || !jobId) return;
    busy = true; render();
    try { await processSnapshot(await post(`${base()}/${action}`, body), generation); failure = ''; }
    catch (error) { showError(error); }
    finally { busy = false; render(); schedule(); }
  }
  async function resolveMissing(entry) {
    if (busy || cancelled) return;
    busy = true; render();
    try {
      const result = await pick('pdf');
      if (!result?.cancelled && result?.path && !cancelled) {
        await processSnapshot(await post(`${base()}/resolve`, {entryId:entry.id, path:result.path}), generation);
      }
    } catch (error) { showError(error); }
    finally { busy = false; render(); schedule(); }
  }
  async function requestCancel() {
    if (!active || cancelled) return;
    cancelled = true; render();
    // If a request or document delivery is in flight, wait without replaying it.
    while (busy && active) await new Promise(resolve => setTimeout(resolve, 50));
    if (!active || !jobId) return;
    busy = true;
    try { await processSnapshot(await post(`${base()}/cancel`, {}), generation); failure = ''; }
    catch (error) { cancelled = false; jobError(error); }
    finally { busy = false; render(); schedule(); }
  }
  choose.addEventListener('click', async () => {
    if (active || busy || startUncertain) return;
    busy = true; render();
    try { const result = await pick('bookx-folder'); if (!result?.cancelled && result?.path) { path.value = result.path; busy = false; await begin(); } }
    catch (error) { showError(error); }
    finally { busy = false; render(); }
  });
  start.addEventListener('click', begin);
  path.addEventListener('input', render);
  cancel.addEventListener('click', requestCancel);
  close.addEventListener('click', () => { if (active) requestCancel(); else dialog.close(); });
  dialog.addEventListener('cancel', event => { event.preventDefault(); if (active) requestCancel(); else dialog.close(); });
  download.addEventListener('click', () => {
    const report = {snapshot, results:Object.fromEntries(delivered), error:failure || undefined};
    const url = URL.createObjectURL(new Blob([JSON.stringify(report, null, 2)], {type:'application/json'}));
    const link = document.createElement('a'); link.href = url; link.download = 'bookx-import-report.json'; link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });
  render();
  return {get busy(){return active||busy||opening||startUncertain;},async open() {
    if (dialog.open || opening) return;
    opening = true;
    try { if (await beforeOpen() !== false && !dialog.open) dialog.showModal(); }
    catch (error) { showError(error); }
    finally { opening = false; }
  }};
}
