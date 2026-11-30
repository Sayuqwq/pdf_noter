// Give the browser PDF viewer the original document and print that frame.
export function createPdfPrinter(currentDocument, showError) {
  let frame = null;
  function clear() {
    frame?.remove();
    frame = null;
  }
  function print() {
    const doc = currentDocument();
    if (!doc) return;
    if (navigator.pdfViewerEnabled === false) {
      showError(new Error('当前浏览器未启用 PDF 查看器，无法打印原始 PDF。'));
      return;
    }
    if (frame?.dataset.documentId === doc.id && !frame.dataset.loaded) return;
    clear();
    const view = document.createElement('iframe');
    frame = view;
    view.dataset.documentId = doc.id;
    view.title = '打印原始 PDF';
    view.tabIndex = -1;
    view.setAttribute('aria-hidden', 'true');
    view.style.cssText = 'position:fixed;left:-10000px;top:0;width:800px;height:600px;border:0;pointer-events:none';
    function failed() {
      if (frame !== view) return;
      clear();
      if (currentDocument() === doc) showError(new Error('无法打开原始 PDF 进行打印。'));
    }
    view.onerror = failed;
    view.onload = () => {
      if (frame !== view) return;
      if (currentDocument() !== doc) { clear(); return; }
      try {
        if (view.contentDocument?.contentType !== 'application/pdf') { failed(); return; }
        view.dataset.loaded = 'true';
        const pdf = view.contentWindow;
        pdf.addEventListener('afterprint', () => {
          if (frame === view) clear();
        }, {once: true});
        pdf.print();
      } catch { failed(); }
    };
    view.src = '/api/documents/' + encodeURIComponent(doc.id) + '/file';
    document.body.append(view);
  }
  return {print, clear};
}
