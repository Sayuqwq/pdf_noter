import {readerFetch} from './window-access.js';

/** Observe a native file drag without taking the drop away from its destination. */
export function installFileDropHover(hint) {
  const nativeDrag = document.documentElement.dataset.readerAccess === 'desktop' && navigator.platform.startsWith('Win');
  let target = null, timer = 0, generation = 0;
  function hide() {
    if (!target) return;
    target = null;
    hint.hidden = true;
    clearTimeout(timer);
    generation++;
  }
  // An external source can finish without delivering a terminal DOM event.
  // A motionless, held file must stay visible; elapsed time alone cannot tell.
  function scheduleCheck() {
    const current = ++generation;
    clearTimeout(timer);
    timer = setTimeout(async () => {
      let held = null;
      try {
        const response = await readerFetch('/api/window/file-drag-hover', {
          method:'POST', headers:{'X-Pdf-Noter':'1'}, signal:AbortSignal.timeout(1500)
        });
        if (response.ok) held = await response.json();
      } catch { /* A failed probe conveys no button or window state. */ }
      if (current !== generation) return;
      if (held === false) hide();
      else scheduleCheck();
    }, 450);
  }
  function hover(event) {
    if (!event.dataTransfer?.types.includes('Files')) {
      if (target) hide();
      return;
    }
    target = event.target;
    if (hint.hidden) hint.hidden = false;
    if (nativeDrag) scheduleCheck();
  }
  window.addEventListener('dragenter', hover, true);
  window.addEventListener('dragover', hover, true);
  window.addEventListener('dragleave', event => {
    if (!target || event.relatedTarget?.ownerDocument === document) return;
    // Chromium enters the new child before sending the old child's leave.
    if (event.target === target || event.target === document || event.target === window) hide();
  }, true);
  for (const type of ['drop', 'dragend', 'pointerdown', 'pointerup']) window.addEventListener(type, hide, true);
  // External drags don't send dragend here. Ordinary pointer input resumes
  // when the OS ends a drag, even if the renderer missed the last dragleave.
  window.addEventListener('pointermove', event => { if (target && !event.buttons) hide(); }, true);
  window.addEventListener('keydown', event => {
    if (target && event.key === 'Escape') {
      hide();
      event.stopImmediatePropagation();
    }
  }, true);
  window.addEventListener('blur', hide);
  document.addEventListener('visibilitychange', () => { if (document.hidden) hide(); });
}
