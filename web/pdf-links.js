import {readingBounds,readingPointer} from './view-rotation.js';
import {request, isAbortError} from './request.js';
import {pageResourcePath} from './page-layout.js';

// Acquire link geometry for the page under the pointer independently of text
// extraction. This also handles image hotspots and overview zoom.
export function createPdfLinks(reader) {
  const scope = new AbortController(), options = {signal:scope.signal};
  let current = null, press = null, sequence = 0;
  function releaseClickPoint(entry) {
    const first = entry?.markedClick;
    if (!first || first.released) return;
    first.released = true;
    reader.callbacks.onReleasePdfLinkPoint?.();
  }
  function forget() {
    sequence++;
    press = null;
    const entry = current;
    current = null;
    if (!entry) return;
    entry.controller.abort();
    entry.element.classList.remove('over-pdf-link');
    releaseClickPoint(entry);
  }
  function pageFor(event) {
    if (!reader.callbacks.onPdfLink || reader.tool !== 'select' || !reader.document || reader.callbacks.canFollowPdfLink?.() === false) return null;
    const el = event.target.closest?.('.pdf-page,.translation-page');
    if (!el?.isConnected || el.hidden || el.hasAttribute('data-translation-covered') || event.target.closest('button,input,a')) return null;
    const pages = el.classList.contains('translation-page') ? reader.translation.pages : reader.pages;
    const page = pages[Number(el.dataset.pageIndex)];
    return page?.el === el ? page : null;
  }
  function hit(page, links, point) {
    if (!point || !links?.length) return null;
    const bounds = readingBounds(page.el);
    const x = (point.x - bounds.left) / bounds.width, y = (point.y - bounds.top) / bounds.height;
    return links.find(({url,rect:[left,top,w,h]}) => (!url || reader.callbacks.externalLinksEnabled?.()) &&
      x >= left && x <= left+w && y >= top && y <= top+h);
  }
  function hover(entry) {
    entry.element.classList.toggle('over-pdf-link', !!hit(entry.page, entry.links, entry.point));
  }
  function track(page) {
    if (current?.page === page) return current;
    forget();
    const entry = {page, element:page.el, controller:new AbortController(), point:null};
    current = entry;
    entry.ready = request(pageResourcePath(reader.document.id, page, 'links'), {signal:entry.controller.signal})
      .then(response => {
        if (!response.ok) throw new Error('PDF 链接读取失败');
        return response.json();
      }).then(({links}) => {
        if (current !== entry) return;
        entry.links = links;
        if (entry.markedClick && !hit(page, links, entry.markedClick.point)) releaseClickPoint(entry);
        hover(entry);
      }).catch(error => {
        if (!isAbortError(error,entry.controller.signal)) {
          entry.error = error;
          if (current === entry) releaseClickPoint(entry);
        }
      });
    return entry;
  }
  reader.scrollContainer.addEventListener('pointermove', event => {
    if (press && Math.hypot(readingPointer(event).clientX-press.x,readingPointer(event).clientY-press.y) > 4) press = null;
    if (event.buttons) return;
    const page = pageFor(event);
    if (!page) { if (current) forget(); return; }
    const entry = track(page);
    entry.point = {x:readingPointer(event).clientX,y:readingPointer(event).clientY};
    const first = entry.markedClick;
    if (first && !first.released && Math.hypot(readingPointer(event).clientX-first.point.x,readingPointer(event).clientY-first.point.y)>4) releaseClickPoint(entry);
    if (entry.links?.length) hover(entry);
  }, options);
  reader.scrollContainer.addEventListener('pointerleave', forget, options);
  const invalidate = event => {
    sequence++; press = null;
    if (event.type !== 'pointerdown') releaseClickPoint(current);
  };
  for (const type of ['pointerdown','pointercancel','wheel','keydown'])
    window.addEventListener(type,invalidate,{...options,capture:true,passive:true});
  window.addEventListener('blur',invalidate,options);
  reader.scrollContainer.addEventListener('scroll',invalidate,options);
  reader.scrollContainer.addEventListener('pointerdown', event => {
    const page = event.button === 0 && pageFor(event);
    if (!page) return;
    if (current?.error) forget();
    track(page);
    press = {page,x:readingPointer(event).clientX,y:readingPointer(event).clientY};
  },options);
  function highlightClickPoint(id) {
    const first = current?.markedClick;
    if (!first || first.released || !first.ids.includes(id)) return null;
    if (first.ticket === sequence || first.doubleTicket === sequence || (press?.page === current.page && first.ticket === sequence-1)) return first.point;
    return null;
  }
  function click(event, highlightIds = [], onCoveredSingle) {
    const page = pageFor(event), start = press, entry = current;
    press = null;
    const altView = reader.translation.altHeld && (page?.revision ? reader.translation.mode === 'peek' : reader.translation.mode === 'overlay');
    if (!start || !page || start.page !== page || entry?.page !== page || event.defaultPrevented ||
        event.button || event.ctrlKey || event.shiftKey || (event.altKey && !altView) || event.metaKey ||
        Math.hypot(readingPointer(event).clientX-start.x,readingPointer(event).clientY-start.y) > 4) return;
    const click=reader.textSelection?.clickPoint(event)??readingPointer(event);
    const point = {x:click.clientX,y:click.clientY}, ticket = sequence;
    const first = entry.markedClick;
    const covered = highlightIds.length > 0, second = event.detail === 2;
    if (covered && second) {
      if (first?.ticket !== ticket-1 || !first.ids.some(id => highlightIds.includes(id))) return false;
      first.doubleTicket = ticket;
    } else {
      releaseClickPoint(entry);
      entry.markedClick = null;
      if (!covered && second && first?.ticket === ticket-1) return false;
    }
    if (covered && !second) {
      if (event.detail !== 1 || !window.getSelection()?.isCollapsed) return false;
      if (entry.links && !hit(page,entry.links,point)) return false;
      entry.markedClick = {point, ids:highlightIds, ticket};
      // Ordinary mark selection is immediate, including on a cold page.
      if (!onCoveredSingle) return false;
    }
    function follow() {
      if (ticket !== sequence || entry !== current || pageFor(event) !== page) return;
      // Chromium normally selects a word on the second press. Only a completed
      // stationary double-click on the same marked link takes precedence.
      if (!(covered && second) && !window.getSelection()?.isCollapsed) return;
      if (entry.error) { reader.callbacks.onError?.(entry.error); return; }
      const target = hit(page,entry.links,point);
      if (covered && second) releaseClickPoint(entry);
      if (!target || (covered && second && target !== hit(page,entry.links,first.point))) return false;
      if (covered && !second) onCoveredSingle();
      else reader.callbacks.onPdfLink(target, covered, Boolean(page.revision));
      return true;
    }
    if (!entry.links) {
      if(covered&&second){
        // At the bottom edge the text popup may appear directly under the
        // pointer. Do not let that synthetic pointerleave cancel the pending
        // double click. Restore normal word selection if this isn't a link.
        reader.cancelSelectionRead();
        entry.ready.then(()=>{
          if(!follow()&&entry===current&&sequence===ticket&&!window.getSelection()?.isCollapsed)
            reader.queueSelectionRead();
        });
        return true;
      }
      entry.ready.then(follow);return;
    }
    if (!follow()) return false;
    event.stopPropagation();
    return true;
  }
  return {click, highlightClickPoint, forget,
    detachPage(page) { if (current?.page === page) forget(); },
    destroy() { forget(); scope.abort(); }};
}
