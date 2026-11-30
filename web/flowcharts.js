/* Small content bridge. Mermaid itself is loaded lazily in an opaque-origin sandbox. */
(() => {
  'use strict';
  if (globalThis.LeafFlowcharts) return;
  const SVG = 'http://www.w3.org/2000/svg';
  const tags = new Set('svg g defs marker path rect circle ellipse polygon polyline line text tspan title desc'.split(' '));
  const attributes = new Set('viewBox x y x1 x2 y1 y2 dx dy width height rx ry r cx cy d points transform markerWidth markerHeight refX refY orient markerUnits preserveAspectRatio fill fill-opacity stroke stroke-width stroke-opacity stroke-dasharray stroke-dashoffset stroke-linecap stroke-linejoin opacity font-family font-size font-weight font-style text-anchor dominant-baseline alignment-baseline paint-order'.split(' '));
  const states = new WeakMap();
  const readings = new WeakMap();
  const cache = new Map();
  const inflight = new Map();
  const queue = [];
  let frame, host, port, boot, active, running = false, sequence = 0;
  const instance = `leafchart${Math.random().toString(36).slice(2)}`;
  const styles = `
    .leafnote-flowchart { display:block; margin:10px 0; padding:12px; overflow:auto; max-width:100%; min-height:24px; border:1px solid #e8e8e8; border-radius:10px; background:#fff; color:#365443; white-space:normal; }
    .leafnote-flowchart svg { display:block; max-width:100%; height:auto; max-height:none; margin:0 auto; }
    .leafnote-flowchart[data-flowchart-state="error"] { color:#9e382d; background:#fff7f4; white-space:pre-wrap; overflow-wrap:anywhere; }
    .leafnote-flowchart[data-flowchart-state="loading"] { color:#69796f; }
    pre[data-leafnote-flowchart="true"][hidden] { display:none!important; }
  `;

  function sourceError(source) {
    if (!source.trim()) return '请输入 Mermaid 流程图代码。';
    if (source.length > 12000 || source.split('\n').length > 250) return '流程图过长，请限制在 12000 字符、250 行以内。';
    if (/%%\s*\{|^\s*---/m.test(source)) return '流程图不支持配置指令或 frontmatter。';
    if (!/^\s*(?:%%[^\n]*\n\s*)*(?:flowchart|graph)\s+(?:TB|TD|BT|LR|RL)\b/.test(source)) return '仅支持 Mermaid flowchart / graph 流程图，请指定 TB 或 LR 等方向。';
    if (/(?:^|[;\n])\s*click\s|\b(?:image|img|icon)\s*:/i.test(source) || /(?:https?:|data:|javascript:|url\s*\()/i.test(source)) return '流程图不支持链接、图片或外部资源。';
    return '';
  }

  function reset() {
    port?.close(); port = null;
    frame?.remove(); frame = null;
    host?.remove(); host = null;
    boot = null;
  }

  function connect() {
    if (boot) return boot;
    boot = new Promise((resolve, reject) => {
      const iframe = document.createElement('iframe');
      frame = iframe;
      const wrapper = document.createElement('leafnote-flowchart-host');
      host = wrapper;
      wrapper.dataset.leafnoteRoot = 'true';
      wrapper.setAttribute('aria-hidden', 'true');
      // Keep the transparent measurement frame inside the viewport so Chromium lays out its SVGs.
      wrapper.style.cssText = 'position:fixed!important;left:0!important;top:0!important;width:min(1200px,100vw)!important;height:min(900px,100vh)!important;overflow:hidden!important;opacity:0!important;pointer-events:none!important;display:block!important;visibility:visible!important;';
      const shadow = wrapper.attachShadow({ mode: 'closed' });
      iframe.title = '页笺流程图隔离渲染器';
      iframe.setAttribute('aria-hidden', 'true');
      iframe.setAttribute('sandbox', 'allow-scripts');
      iframe.tabIndex = -1;
      iframe.style.cssText = 'position:absolute!important;inset:0!important;width:100%!important;height:100%!important;pointer-events:none!important;border:0!important;display:block!important;visibility:visible!important;';
      const timeout = setTimeout(() => { reset(); reject(new Error('流程图渲染器加载超时，请重试。')); }, 10000);
      iframe.addEventListener('load', () => {
        if (frame !== iframe) return;
        const channel = new MessageChannel();
        port = channel.port1;
        port.onmessage = (event) => {
          const message = event.data;
          if (message?.ready === true) { clearTimeout(timeout); resolve(); return; }
          if (message?.layoutReady === true) { retryWaiting(); return; }
          if (active && message?.id === active.id) active.finish(message);
        };
        port.start();
        iframe.contentWindow.postMessage({ type: 'leafnote-flowchart-connect' }, '*', [channel.port2]);
      }, { once: true });
      try {
        iframe.src = '/vendor/flowcharts/flowchart-renderer.html';
        shadow.append(iframe);
        document.documentElement.append(wrapper);
      } catch (_) {
        clearTimeout(timeout); reset(); reject(new Error('流程图渲染器不可用，请刷新页面后重试。'));
      }
    });
    return boot;
  }

  async function pump() {
    if (running) return;
    running = true;
    try {
      while (queue.length) {
        const job = queue.shift();
        try {
          await connect();
          const result = await new Promise((resolve, reject) => {
            const id = `${instance}-${++sequence}`;
            const timeout = setTimeout(() => { active = null; reset(); reject(new Error('流程图渲染超时，请简化代码后重试。')); }, 12000);
            active = { id, finish(message) {
              clearTimeout(timeout); active = null;
              if (message.layoutUnavailable) reject(new DOMException('流程图等待窗口完成布局。', 'InvalidStateError'));
              else if (message.error) reject(new Error(String(message.error).slice(0, 450)));
              else resolve(message.tree);
            } };
            try { port.postMessage({ id, source: job.source, fontSize: job.fontSize }); }
            catch (error) { clearTimeout(timeout); active = null; reset(); reject(error); }
          });
          cache.set(job.key, result);
          while (cache.size > 32) cache.delete(cache.keys().next().value);
          job.resolve(result);
        } catch (error) { job.reject(error); }
      }
    } finally { running = false; }
  }

  function request(source, fontSize, key) {
    if (cache.has(key)) return Promise.resolve(cache.get(key));
    if (inflight.has(key)) return inflight.get(key);
    if (queue.length >= 16) return Promise.reject(new Error('待渲染流程图过多，请稍后重试。'));
    const pending = new Promise((resolve, reject) => {
      queue.push({ source, fontSize, key, resolve, reject });
      void pump();
    }).then((tree) => { inflight.delete(key); return tree; }, (error) => { inflight.delete(key); throw error; });
    inflight.set(key, pending);
    return pending;
  }

  // Rebuild, never parse or insert renderer markup in the page or extension context.
  function rebuild(tree) {
    if (!tree || tree.tag !== 'svg' || JSON.stringify(tree).length > 1000000) throw new Error('流程图结果无效。');
    const prefix = `${instance}-svg${++sequence}-`;
    let count = 0;
    function visit(node, depth) {
      if (++count > 8000 || depth > 100) throw new Error('流程图过于复杂。');
      if (typeof node === 'string') return document.createTextNode(node.slice(0, 12000));
      if (!node || !tags.has(node.tag) || !Array.isArray(node.children)) throw new Error('流程图包含不支持的元素。');
      const element = document.createElementNS(SVG, node.tag);
      for (const [name, value] of Object.entries(node.attrs || {})) {
        if (typeof value !== 'string' || value.length > 64000) continue;
        if (name === 'id' && /^m\d+$/.test(value)) element.setAttribute('id', prefix + value);
        else if (/^marker-(start|mid|end)$/.test(name) && /^url\(#m\d+\)$/.test(value)) element.setAttribute(name, value.replace('#', `#${prefix}`));
        else if (attributes.has(name) && !/url\s*\(|[<>]/i.test(value)) element.setAttribute(name, value);
      }
      for (const child of node.children) element.append(visit(child, depth + 1));
      return element;
    }
    const svg = visit(tree, 0);
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', 'Mermaid 流程图');
    return svg;
  }

  function layout(container) {
    container.dispatchEvent(new CustomEvent('leafnote-flowchart-layout', { bubbles: true, composed: true }));
  }

  function render(container, source, fontSize = 15) {
    if (!container || typeof container.replaceChildren !== 'function') return Promise.resolve(false);
    source = String(source ?? '').replace(/\r\n?/g, '\n');
    fontSize = Math.max(10, Math.min(32, Number(fontSize) || 15));
    const key = `${fontSize}\n${source}`;
    const previous = states.get(container);
    if (previous?.key === key && (container.dataset.flowchartState === 'ready' || !previous.completed)) return previous.promise;
    const state = { key, promise: null };
    states.set(container, state);
    container.classList.add('leafnote-flowchart', 'leafnote-flowchart-preview');
    container.dataset.flowchartState = 'loading';
    container.textContent = '正在生成流程图…';
    const current = () => states.get(container) === state && container.isConnected;
    state.promise = (async () => {
      try {
        const error = sourceError(source);
        if (error) throw new Error(error);
        const tree = await request(source, fontSize, key);
        if (!current()) return false;
        const svg = rebuild(tree);
        // Fit ordinary diagrams, but scroll large ones instead of shrinking their
        // labels below a readable size in a narrow annotation or editor preview.
        const width = svg.viewBox.baseVal.width;
        if (Number.isFinite(width) && width > 0) svg.style.minWidth = `${Math.ceil(width * Math.min(1, 12 / fontSize))}px`;
        container.replaceChildren(svg);
        container.dataset.flowchartState = 'ready';
        layout(container);
        return true;
      } catch (error) {
        if (current()) {
          container.textContent = String(error?.message || '流程图无法渲染，请检查 Mermaid 语法。');
          const waiting = error?.name === 'InvalidStateError';
          container.dataset.flowchartState = waiting ? 'waiting' : 'error';
          if (waiting) state.retry = () => {
            const pre = container.previousElementSibling;
            if (pre && readings.get(pre)?.preview === container) void hydrate(pre.parentNode, fontSize);
            else void render(container, source, fontSize);
          };
          layout(container);
        }
        return false;
      } finally { state.completed = true; }
    })();
    return state.promise;
  }

  function hydrate(target, fontSize = 15) {
    if (!target?.querySelectorAll) return Promise.resolve([]);
    const blocks = [...target.querySelectorAll('pre[data-leafnote-flowchart="true"]')];
    return Promise.all(blocks.map((pre) => {
      const source = globalThis.LeafRichText?.codeText?.(pre) ?? pre.textContent;
      let record = readings.get(pre);
      if (!record || record.preview.parentNode !== pre.parentNode) {
        record?.preview.remove();
        const preview = document.createElement('div');
        preview.setAttribute('contenteditable', 'false');
        pre.after(preview);
        record = { preview, source, token: 0 };
        readings.set(pre, record);
      }
      const token = ++record.token;
      record.source = source;
      // Raw code stays in the document and remains visible whenever rendering fails.
      pre.hidden = record.preview.dataset.flowchartState === 'ready' && states.get(record.preview)?.key === `${Math.max(10, Math.min(32, Number(fontSize) || 15))}\n${String(source).replace(/\r\n?/g, '\n')}`;
      return render(record.preview, source, fontSize).then((ready) => {
        if (record.token === token && pre.isConnected && (globalThis.LeafRichText?.codeText?.(pre) ?? pre.textContent) === source) {
          pre.hidden = ready;
          layout(record.preview);
        }
        return ready;
      });
    }));
  }

  function retryWaiting() {
    if (document.hidden) return;
    for (const preview of document.querySelectorAll('.leafnote-flowchart[data-flowchart-state="waiting"]')) states.get(preview)?.retry?.();
  }
  document.addEventListener('visibilitychange', retryWaiting);
  window.addEventListener('focus', retryWaiting);
  globalThis.LeafFlowcharts = { styles, render, hydrate };
})();

export const flowchartStyles = globalThis.LeafFlowcharts.styles;
export const hydrateFlowcharts = (container, fontSize = 15) => globalThis.LeafFlowcharts.hydrate(container, fontSize);
