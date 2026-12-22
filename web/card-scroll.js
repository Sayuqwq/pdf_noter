const scrollField = '.card-scroll,.editor-body-viewport>.rich-editor';

export function installCardScrollChaining(viewport, getScale) {
  // At fractional zoom Blink can land past the CSS endpoint. Without
  // normalization its next outward wheel scrolls the field back one pixel.
  viewport.addEventListener('scroll', event => {
    const element = event.target;
    if (!element.matches?.(scrollField)) return;
    const bottom = element.scrollHeight - element.clientHeight;
    if (element.scrollTop > bottom) element.scrollTop = bottom;
  }, {capture:true, passive:true});

  // At some scales the CSS endpoint itself lies between device pixels and
  // cannot be represented by scrollTop. Claim only that outward input before
  // Chromium sees it. There is never a deferred replay of a native wheel.
  let scrollingTo = null;
  const forget = () => { scrollingTo = null; };
  function interrupt() {
    if (scrollingTo === null) return;
    forget();
    viewport.scrollTo({top:viewport.scrollTop, behavior:'instant'});
  }
  viewport.addEventListener('scrollend', forget);
  viewport.addEventListener('pointerdown', interrupt, true);
  viewport.addEventListener('keydown', interrupt, true);
  window.addEventListener('blur', interrupt);
  viewport.addEventListener('wheel', event => {
    const field = event.target.closest?.(scrollField);
    if (!field || event.defaultPrevented || !event.cancelable || event.ctrlKey || event.metaKey ||
        event.shiftKey || event.deltaX || event.deltaY <= 0) {
      interrupt();
      return;
    }
    const bottom = field.scrollHeight - field.clientHeight;
    const distance = Math.abs(bottom - field.scrollTop);
    if (bottom <= 0 || distance > 1 || distance < .001) {
      forget();
      return;
    }
    for (let child = event.target; child !== field; child = child.parentElement) {
      if (child.scrollHeight - child.clientHeight - child.scrollTop > 1 &&
          ['auto', 'scroll'].includes(getComputedStyle(child).overflowY)) {
        forget();
        return;
      }
    }
    event.preventDefault();
    const unit = event.deltaMode === 2 ? viewport.clientHeight : (event.deltaMode === 1 ? 16 : 1) / getScale();
    scrollingTo = Math.min(viewport.scrollHeight - viewport.clientHeight,
      (scrollingTo ?? viewport.scrollTop) + event.deltaY * unit);
    viewport.scrollTo({top:scrollingTo, behavior:'smooth'});
  },{passive:false});
}
