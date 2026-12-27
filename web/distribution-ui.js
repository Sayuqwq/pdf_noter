import {uiText} from './ui-language.js';
import {createTransferView} from './transfer-progress.js';

/** Agent setup is modeless: Explorer opens and existing editing gestures still work. */
export function distributionUI({api, documents, restart, onError, showPublishedVersion}) {
  const $ = id => document.getElementById(id);
  const panel = $('agent-setup'), dialog = $('reader-update-dialog');
  const transfer=createTransferView();
  function showTransfer(){
    if(updateState?.phase!=='downloading'){transfer(null);return;}
    transfer($(dialog.open?'reader-update-progress':'pdf-open-progress'),uiText('页笺更新'),
      updateState.progress||{stage:'prepare'},updateState.detail);
  }
  dialog.addEventListener('close',showTransfer);
  const post = (path, body = {}) => api('/api/' + path, {method:'POST',
    headers:{'Content-Type':'application/json'}, body:JSON.stringify(body)});
  let active = false, timer, setupTimer, updateState, startupNoticeDay;
  const setup = action => post('setup/' + action);
  function action(id, fn) {
    $(id).addEventListener('click', () => Promise.resolve().then(fn).catch(onError));
  }
  function setupMessage(state) {
    return state.state === 'complete' && !state.waiting ? '初始化完成 · ' + state.client :
      state.waiting ? '等待 Agent 通过新连接确认…' : '';
  }
  function showSetup(state) {
    $('settings-dialog').close();
    $('agent-style').value = state.style;
    const select = $('agent-reference');
    select.replaceChildren(new Option('不使用样本', ''));
    const choices = documents();
    if (state.reference && !choices.some(doc => doc.id === state.reference.id))
      choices.push({...state.reference, name:uiText('{0}（未打开）', state.reference.name)});
    for (const doc of choices) {
      const option = new Option(doc.name, doc.id);
      option.translate = false;
      select.add(option);
    }
    select.value = state.reference?.id || '';
    $('agent-state').textContent = setupMessage(state);
    $('agent-prompt').hidden = true;
    $('agent-skip').textContent = state.state === 'complete' ? '完成' : '稍后配置';
    panel.showPopover();
  }
  async function dismiss() {
    await setup('skip');
    clearTimeout(setupTimer);
    panel.hidePopover();
  }
  async function waitForReceipt() {
    if (!panel.matches(':popover-open')) return;
    const state = await setup('status');
    $('agent-state').textContent = setupMessage(state);
    if (state.state === 'complete' && !state.waiting) {
      $('agent-prompt').hidden = true;
      $('agent-skip').textContent = '完成';
    } else if (state.waiting) setupTimer = setTimeout(() => waitForReceipt().catch(onError), 1000);
  }
  const openSetup = async () => showSetup(await setup('status'));
  action('open-agent-setup', openSetup);
  action('home-agent-setup', openSetup);
  const defaultPdf = $('open-default-pdf'), confirmation = $('default-pdf-dialog');
  defaultPdf.addEventListener('click', () => {
    confirmation.returnValue = '';
    confirmation.showModal();
  });
  confirmation.addEventListener('close', async () => {
    if (confirmation.returnValue !== 'confirm' || defaultPdf.disabled) return;
    defaultPdf.disabled = true;
    try { await post('window/default-pdf', {confirmed:true}); }
    catch (error) { onError(error); }
    finally { defaultPdf.disabled = false; }
  });
  action('agent-skip', dismiss);
  action('agent-close', dismiss);
  action('agent-copy', async () => {
    const state = await setup('prompt'), field = $('agent-prompt');
    field.value = state.prompt;
    field.hidden = false;
    try { await navigator.clipboard.writeText(field.value); }
    catch { field.focus(); field.select(); }
    clearTimeout(setupTimer);
    await waitForReceipt();
  });
  action('agent-save-style', async () => {
    await post('setup/style', {style:$('agent-style').value, referenceId:$('agent-reference').value || null});
    $('agent-state').textContent = '批注风格已保存';
  });
  function paintVersions(state) {
    const label = (version, revision, language) => 'v' + version + (revision ? ' @' + revision : '') +
      (language ? ' · ' + uiText('语言更新{0}', language) : '');
    $('reader-update-versions').textContent = label(state.currentVersion, state.currentRevision, state.currentLanguage) + ' → ' +
      label(state.version, state.revision, state.languageUpdate) + ' · pushed' + state.publishedSequence;
  }
  document.addEventListener('pdf-noter-language', () => {
    if (updateState?.available) paintVersions(updateState);
    showTransfer();
  });
  function paint(state) {
    updateState = state;
    showPublishedVersion(state.version, state.publishedSequence);
    $('automatic-updates').checked = state.automatic;
    const working = state.phase !== 'idle';
    $('update-download').hidden = !state.available || state.ready;
    $('update-download').disabled = working;
    $('update-settings-hint').hidden = !state.available;
    const versions = $('reader-update-versions'), advance = $('reader-update-advance');
    versions.hidden = advance.hidden = !state.available;
    if (state.available) {
      paintVersions(state);
      advance.textContent = state.languageBehind
        ? `程序将前进 ${state.behind} 个公开版本，语言包将前进 ${state.languageBehind} 版。`
        : `程序将前进 ${state.behind} 个公开版本。`;
    }
    $('update-restart').hidden = $('update-later').hidden = !state.ready;
    const message = state.phase === 'checking' ? '正在检查更新…' :
      state.phase === 'downloading' ? '' :
      state.error || (state.ready ? '更新已就绪。' : state.available ? '' : state.detail || '当前已是最新公开版本。');
    if ($('reader-update-detail').textContent !== message) $('reader-update-detail').textContent = message;
    showTransfer();
    clearTimeout(timer);
    timer = setTimeout(refresh, state.phase==='downloading' ? 400 : working ? 1000 : 60000);
    tryStartupNotice();
  }
  async function refresh() {
    try { paint(await post('updates/status')); }
    catch { timer = setTimeout(refresh, updateState?.phase==='downloading' ? 2000 : 60000); }
  }
  function showUpdate() {
    $('settings-dialog').close();
    if (!dialog.open) dialog.showModal();
    showTransfer();
  }
  function tryStartupNotice() {
    if (!startupNoticeDay || !updateState || updateState.phase !== 'idle') return;
    if (!updateState.automatic || !updateState.available ||
        new Date(startupNoticeDay + 'T00:00:00').toDateString() !== new Date().toDateString()) {
      startupNoticeDay = null;
      return;
    }
    if (document.querySelector('dialog[open]') || panel.matches(':popover-open')) return;
    startupNoticeDay = null;
    dialog.showModal();
  }
  document.addEventListener('close', tryStartupNotice, true);
  panel.addEventListener('toggle', tryStartupNotice);
  action('check-reader-updates', async () => {
    startupNoticeDay = null;
    showUpdate();
    paint(await post('updates/check'));
  });
  action('update-download', async () => paint(await post('updates/download')));
  action('update-later', () => dialog.close());
  action('update-restart', async () => { dialog.close(); await restart(); });
  $('automatic-updates').addEventListener('change', async event => {
    try { paint(await post('updates/automatic', {enabled:event.target.checked})); }
    catch (error) { await refresh(); onError(error); }
  });
  window.addEventListener('pagehide', () => { clearTimeout(timer); clearTimeout(setupTimer); });
  return async function start() {
    if (active || !window.__pdfNoterNativeExitReady) return;
    active = true;
    defaultPdf.disabled = false;
    try {
      const state = await setup('status');
      if (state.state === 'new') showSetup(state);
      if (window.pdfNoterLinux) {
        $('automatic-updates').closest('.settings-external-links').hidden=true;
        defaultPdf.hidden=true;
        return;
      }
      const updates = await post('updates/startup');
      startupNoticeDay = updates.startupNoticeDay;
      paint(updates);
    } catch (error) { active = false; onError(error); }
  };
}
