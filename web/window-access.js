let credential = '';

export function setWindowAccess(value) {
  credential = value || '';
}

export function readerFetch(url, options = {}) {
  if (!credential || (options.method || 'GET').toUpperCase() !== 'POST') return fetch(url, options);
  const target = new URL(url, location.href);
  if (target.origin !== location.origin || !target.pathname.startsWith('/api/')) return fetch(url, options);
  const headers = new Headers(options.headers);
  headers.set('X-Pdf-Noter-Access', credential);
  return fetch(url, {...options, headers});
}
