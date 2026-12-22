import {uiText} from './ui-language.js';

/** App choices are explicit; Escape always cancels without discarding work. */
export function choose(title, message, options, {exit=false, confirmDelay=0, signal}={}) {
  return new Promise(resolve => {
    const dialog = document.createElement('dialog'); dialog.className = 'choice-dialog';
    if(exit)dialog.dataset.exitDialog='';
    dialog.setAttribute('aria-label', title);
    const heading = document.createElement('h2'); heading.textContent = title;
    const description = document.createElement('p'); description.textContent = message;
    const actions = document.createElement('div'); actions.className = 'dialog-footer';
    let settled = false, delayedButton, deadline = Infinity, timer;
    const abort = () => finish('cancel');
    const finish = value => {
      if (settled) return;
      signal?.removeEventListener('abort', abort);
      settled = true; clearTimeout(timer); dialog.close(); dialog.remove(); resolve(value);
    };
    if (signal?.aborted) return abort();
    signal?.addEventListener('abort', abort, {once:true});
    for (const [value, label, primary] of options) {
      const button = document.createElement('button'); button.textContent = label;
      button.dataset.choice = value; button.className = primary ? 'primary-button' : 'quiet-button';
      if (primary && confirmDelay) { delayedButton = button; button.disabled = true; }
      button.addEventListener('click', () => {
        if (button === delayedButton && (button.disabled || performance.now() < deadline)) return;
        finish(value);
      });
      actions.append(button);
    }
    dialog.append(heading, description, actions); document.body.append(dialog);
    dialog.addEventListener('cancel', event => { event.preventDefault(); finish('cancel'); });
    dialog.showModal();
    if (delayedButton) {
      const label = delayedButton.textContent;
      deadline = performance.now() + confirmDelay;
      const update = () => {
        const remaining = deadline - performance.now();
        const seconds = Math.ceil(remaining / 1000);
        delayedButton.disabled = remaining > 0;
        delayedButton.textContent = remaining > 0 ? uiText('{0}（{1} 秒）', uiText(label), seconds) : uiText(label);
        if (remaining > 0) timer = setTimeout(update, Math.max(1, remaining - (seconds - 1) * 1000));
      };
      update();
    }
  });
}
