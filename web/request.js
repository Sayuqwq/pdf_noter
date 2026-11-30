import {readerFetch} from './window-access.js';

/** Bounded retries for idempotent local-service reads. Mutations are never replayed. */
export class RequestError extends Error {
  constructor(message, { kind = 'network', status = 0, cause } = {}) {
    super(message, { cause });
    this.name = 'RequestError';
    this.kind = kind;
    this.status = status;
  }
}

export function isAbortError(error, signal) {
  return Boolean(signal?.aborted || error?.name === 'AbortError');
}

function pause(ms, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => { clearTimeout(timer); reject(signal.reason || new DOMException('Aborted', 'AbortError')); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve(); }, ms);
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
  });
}

export async function request(url, { retries = 2, timeoutMs = 15000, ...options } = {}) {
  const signal = options.signal;
  const safe = ['GET', 'HEAD'].includes((options.method || 'GET').toUpperCase());
  const attempts = safe ? Math.min(3, Math.max(0, Math.trunc(retries) || 0)) + 1 : 1;
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (signal?.aborted) throw signal.reason || new DOMException('Aborted', 'AbortError');
    const controller = new AbortController();
    let timedOut = false;
    // The combined signal also cancels body reads after fetch has resolved its headers.
    const fetchSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, Math.max(1, timeoutMs));
    let response;
    try {
      response = await readerFetch(url, { ...options, signal: fetchSignal });
    } catch (error) {
      if (signal?.aborted) throw signal.reason || new DOMException('Aborted', 'AbortError');
      if (!timedOut && error?.name === 'AbortError') throw error;
      if (attempt === attempts - 1) throw new RequestError(timedOut
        ? '本地服务响应超时，请稍后重试。'
        : '暂时无法连接本地服务，请确认服务仍在运行后重试。', { kind: timedOut ? 'timeout' : 'network', cause: error });
    } finally {
      clearTimeout(timer);
    }
    if (response && (!safe || ![408, 425, 429, 500, 502, 503, 504].includes(response.status) || attempt === attempts - 1)) return response;
    // Release retry response bodies promptly; their contents are not used by callers.
    await response?.body?.cancel().catch(() => {});
    await pause(attempt === 0 ? 250 : 750, signal);
  }
}
