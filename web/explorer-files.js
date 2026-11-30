// The owned app window receives a short-lived capability from its launcher.
// Peek keeps the batch on the service until every file has been handled.
const progressKey = 'pdf-noter:explorer-open-progress';

export function pauseWhileOpening(ms, signal) {
  return new Promise(resolve => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(finish, ms);
    function finish() {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    }
    signal.addEventListener('abort', finish, {once:true});
  });
}

export async function receiveExplorerFiles({token, api, openFile, onError, storage, signal, pause=pauseWhileOpening}) {
  if (!token) return;
  let progress;
  try { progress = JSON.parse(storage.getItem(progressKey)); } catch { /* Memory works when storage is unavailable. */ }
  let retry = 250;
  const post = (operation, fields) => api('/api/window/open-files/' + operation, {
    method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({token,...fields}), signal,
    timeoutMs:35000
  });
  while (!signal.aborted) {
    try {
      const {request} = await post('next');
      if (!request) { retry = 250; continue; }
      const {id, paths} = request;
      if (progress?.id !== id || !Number.isInteger(progress.index) || progress.index < 0 || progress.index > paths.length)
        progress = {id, index:0};
      while (progress.index < paths.length) {
        if (signal.aborted) return;
        const path = paths[progress.index];
        try { await openFile(path, signal); }
        catch (error) { if (!signal.aborted) onError(path, error); }
        if (signal.aborted) return;
        progress.index++;
        try { storage.setItem(progressKey, JSON.stringify(progress)); } catch { /* Retain the in-memory cursor. */ }
      }
      // A lost acknowledgment response is reconciled by the next peek. Same
      // head means acknowledge again; the strict FIFO cannot re-run a file.
      await post('ack', {id});
      progress = null;
      try { storage.removeItem(progressKey); } catch { /* Optional across reloads. */ }
      retry = 250;
    } catch (error) {
      if (signal.aborted || error.status === 403 || error.status === 404) return;
      await pause(retry, signal);
      retry = Math.min(5000, retry * 2);
    }
  }
}
