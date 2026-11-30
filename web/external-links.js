// Use the desktop opener for both PDF hotspots and reading-card hyperlinks.
// The service looks up the saved browser when it receives the click.
export function createExternalLinks({dialog, cards, api, canFollow, onError}) {
  const checkbox = dialog.querySelector('#external-links-enabled');
  const browser = dialog.querySelector('#external-link-browser');
  let enabled = false, choice = 'system', saving = false;

  function render() {
    checkbox.checked = enabled;
    checkbox.disabled = saving;
    browser.value = choice;
    browser.disabled = saving || !enabled;
    cards.classList.toggle('external-links-off', !enabled);
  }
  function apply(prefs) {
    enabled = prefs.externalLinksEnabled !== false;
    choice = prefs.externalLinkBrowser || 'system';
    render();
  }
  async function change(patch) {
    saving = true;
    checkbox.disabled = browser.disabled = true;
    try {
      apply(await api('/api/preferences', {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(patch)}));
    } catch (error) {
      try { apply(await api('/api/preferences')); } catch {}
      onError(error);
    } finally {
      saving = false;
      render();
    }
  }
  checkbox.addEventListener('change', () => change({externalLinksEnabled:checkbox.checked}));
  browser.addEventListener('change', () => change({externalLinkBrowser:browser.value}));

  function open(url) {
    if (!enabled || saving || !canFollow()) return;
    api('/api/window/open-url', {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({url})}).catch(onError);
  }
  function cardClick(event) {
    const anchor = event.target.closest?.('.card-body a[href]');
    if (!anchor || event.defaultPrevented) return;
    // App-specific protocols in legacy notes keep their existing handler.
    if (enabled && !['http:', 'https:', 'file:', 'mailto:'].includes(anchor.protocol)) return;
    event.preventDefault();
    if (event.button === 0 && !event.ctrlKey && !event.shiftKey && !event.altKey && !event.metaKey &&
        window.getSelection()?.isCollapsed) open(anchor.href);
  }
  cards.addEventListener('click', cardClick);
  cards.addEventListener('auxclick', cardClick);
  return {apply, open, get enabled() { return enabled && !saving; }};
}
