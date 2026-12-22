// Recent documents may include large scans. Decode only the first physical
// page, one visible row at a time, and keep a small window-local image cache.
export function recentCovers(panel) {
  const cache = new Map(), visible = new Set();
  let job = null;
  function schedule() {
    if (job || panel.hidden) return;
    for (const image of visible) {
      if (!image.isConnected || image.hasAttribute('src') || image.dataset.failed) continue;
      const key = image.dataset.cover;
      if (cache.has(key)) {
        const url = cache.get(key);
        cache.delete(key); cache.set(key, url);
        image.src = url;
        continue;
      }
      const controller = new AbortController();
      job = {image, controller};
      load(image, key, controller);
      break;
    }
  }
  async function load(image, key, controller) {
    try {
      const res = await fetch('/api/documents/' + image.dataset.documentId + '/cover', {signal:controller.signal});
      if (!res.ok) throw Error('cover unavailable');
      const blob = await res.blob();
      if (controller.signal.aborted || !visible.has(image)) return;
      const url = URL.createObjectURL(blob);
      cache.set(key, url);
      if (cache.size > 32) {
        const oldest = cache.keys().next().value;
        URL.revokeObjectURL(cache.get(oldest)); cache.delete(oldest);
      }
      image.src = url;
    } catch {
      if (!controller.signal.aborted) image.dataset.failed = '1';
    } finally {
      job = null; schedule();
    }
  }
  const observer = new IntersectionObserver(entries => {
    for (const {target, isIntersecting} of entries) {
      if (isIntersecting && target.isConnected && !panel.hidden) visible.add(target);
      else {
        visible.delete(target); target.removeAttribute('src');
        if (job?.image === target) job.controller.abort();
      }
    }
    schedule();
  }, {root:panel});
  return {
    watch(doc) {
      const image = new Image();
      image.className = 'recent-cover'; image.alt = ''; image.draggable = false;
      if (!doc.missing && !doc.needsRelink) {
        image.dataset.cover = doc.id + ':' + doc.coverRevision;
        image.dataset.documentId = doc.id;
        if (!panel.hidden) observer.observe(image);
      }
      return image;
    },
    resume(image) {
      if (!image.dataset.cover) return;
      delete image.dataset.failed;
      observer.observe(image);
    },
    unwatch(image) {
      observer.unobserve(image);
      visible.delete(image);
      if (job?.image === image) job.controller.abort();
    },
    reset() {
      for (const image of visible) image.removeAttribute('src');
      observer.disconnect(); visible.clear(); job?.controller.abort();
    }
  };
}
