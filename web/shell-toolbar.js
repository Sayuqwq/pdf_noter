export function createShellToolbar() {
  const toolbar = document.querySelector('#shell-toolbar');
  const row = toolbar.querySelector('#toolbar-groups');
  const overflow = toolbar.querySelector('#toolbar-overflow');
  const more = toolbar.querySelector('#toolbar-more');
  const palette = toolbar.querySelector('#color-palette');
  const groups = Array.from(row.children);
  const documentControls = toolbar.querySelectorAll('[data-document-control]');
  const menus = [
    {button: toolbar.querySelector('#app-menu-button'), panel: toolbar.querySelector('#app-menu')},
    {button: more, panel: overflow},
  ];
  let openMenu = null;
  let frame = 0;
  let rangePointer = null;
  let hasDocument = false;
  const widths = new Map();
  let gap = 0;
  let deferred = false;

  function closeMenu(restoreFocus = false) {
    if (!openMenu) return;
    const {button, panel} = openMenu;
    openMenu = null;
    button.setAttribute('aria-expanded', 'false');
    panel.removeAttribute('data-open');
    panel.inert = true;
    if (restoreFocus) button.focus({preventScroll: true});
  }

  function focusableControls(panel) {
    return Array.from(panel.querySelectorAll('button:enabled, input:enabled, select:enabled'))
      .filter(control => control.getClientRects().length);
  }

  function showMenu(menu, fromEnd = false) {
    closeMenu();
    openMenu = menu;
    menu.button.setAttribute('aria-expanded', 'true');
    menu.panel.setAttribute('data-open', '');
    menu.panel.inert = false;
    const controls = focusableControls(menu.panel);
    controls.at(fromEnd ? -1 : 0)?.focus();
  }

  function layout() {
    const available = widths.get(row);
    if (!available) return;
    const focused = document.activeElement;
    deferred = rangePointer !== null || (toolbar.contains(focused) && focused.matches('input, select'));
    if (deferred) return;
    let used = 0;
    const firstHidden = groups.findIndex(group => {
      const width = widths.get(group);
      if (!width) return false;
      used += width + (used ? gap : 0);
      return used > available;
    });
    const visibleCount = firstHidden < 0 ? groups.length : firstHidden;
    // Only move the boundary between the visible prefix and the overflow.
    // Controls keep their own event handlers and native values.
    for (let index = 0; index < visibleCount; index++) {
      const group = groups[index];
      if (group.parentElement !== row) row.append(group);
    }
    for (let index = groups.length - 1; index >= visibleCount; index--) {
      const group = groups[index];
      if (group.parentElement !== overflow) overflow.prepend(group);
    }
    // Help and release history are permanent entries, even on a wide window.
    if (focused !== document.activeElement && toolbar.contains(focused)) {
      if (overflow.contains(focused) && openMenu?.panel !== overflow) more.focus({preventScroll: true});
      else focused.focus({preventScroll: true});
    }
  }

  function queueLayout() {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      layout();
    });
  }

  function syncPalette() {
    for (const control of palette.querySelectorAll('button')) control.disabled = !hasDocument;
  }

  function setDocument(value) {
    hasDocument = Boolean(value);
    for (const control of documentControls) control.disabled = !hasDocument;
    syncPalette();
  }

  for (const menu of menus) {
    menu.button.addEventListener('click', () => {
      if (openMenu === menu) closeMenu(true);
      else showMenu(menu);
    });
    menu.button.addEventListener('keydown', event => {
      if (!['ArrowDown', 'ArrowUp'].includes(event.key)) return;
      event.preventDefault();
      showMenu(menu, event.key === 'ArrowUp');
    });
    menu.panel.addEventListener('keydown', event => {
      if (!event.target.matches('button')) return;
      const controls = focusableControls(menu.panel);
      const current = controls.indexOf(event.target);
      let next;
      switch (event.key) {
        case 'ArrowUp':
        case 'ArrowLeft': next = (current - 1 + controls.length) % controls.length; break;
        case 'ArrowDown':
        case 'ArrowRight': next = (current + 1) % controls.length; break;
        case 'Home': next = 0; break;
        case 'End': next = controls.length - 1; break;
        default: return;
      }
      event.preventDefault();
      controls[next]?.focus();
    });
    menu.panel.addEventListener('click', event => {
      if (openMenu === menu && event.target.closest('button:enabled')) {
        closeMenu(menu.panel.contains(document.activeElement));
      }
    });
  }

  function closeOutside(event) {
    if (openMenu && !openMenu.panel.contains(event.target) && !openMenu.button.contains(event.target)) {
      closeMenu();
    }
  }

  window.addEventListener('pointerdown', closeOutside, true);
  document.addEventListener('focusin', closeOutside);
  window.addEventListener('keydown', event => {
    if (!openMenu || event.key !== 'Escape' || event.isComposing) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    closeMenu(true);
  }, true);
  toolbar.addEventListener('focusout', () => { if (deferred) queueLayout(); });
  toolbar.addEventListener('pointerdown', event => {
    if (event.target.matches('input[type=range]')) rangePointer = event.pointerId;
  });
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    window.addEventListener(type, event => {
      if (event.pointerId !== rangePointer) return;
      rangePointer = null;
      if (deferred) queueLayout();
    }, true);
  }
  window.addEventListener('blur', () => {
    if (rangePointer === null) return;
    rangePointer = null;
    if (deferred) queueLayout();
  });

  // Integrate sizes reported after layout. A focus change alone should never
  // synchronously lay out a long document just to measure its toolbar.
  const sizes = new ResizeObserver(entries => {
    let changed = false;
    for (const entry of entries) {
      const width = entry.target === row ? entry.contentRect.width : entry.borderBoxSize[0].inlineSize;
      if (widths.get(entry.target) === width) continue;
      widths.set(entry.target, width);
      if (entry.target === row) gap = parseFloat(getComputedStyle(row).columnGap) || 0;
      changed = true;
    }
    if (changed) queueLayout();
  });
  sizes.observe(row);
  for (const group of groups) sizes.observe(group, {box:'border-box'});
  new MutationObserver(syncPalette).observe(palette, {childList: true});
  return {layout, closeMenus: () => closeMenu(), setDocument};
}
