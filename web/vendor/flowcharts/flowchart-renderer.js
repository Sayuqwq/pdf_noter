/* Runs only in the manifest sandbox: no extension APIs or network access. */
(() => {
  'use strict';
  const tags = new Set('svg g defs marker path rect circle ellipse polygon polyline line text tspan title desc'.split(' '));
  const geometry = new Set('viewBox x y x1 x2 y1 y2 dx dy width height rx ry r cx cy d points transform markerWidth markerHeight refX refY orient markerUnits preserveAspectRatio'.split(' '));
  const presentation = 'fill fill-opacity stroke stroke-width stroke-opacity stroke-dasharray stroke-dashoffset stroke-linecap stroke-linejoin opacity font-family font-size font-weight font-style text-anchor dominant-baseline alignment-baseline paint-order'.split(' ');
  const stage = document.getElementById('stage');
  let port;
  let busy = false;
  let serial = 0;
  let layoutObserver;
  const diagramPadding = 16;

  function validate(source) {
    if (typeof source !== 'string' || !source.trim() || source.length > 12000 || source.split('\n').length > 250) throw new Error('流程图过长，请限制在 12000 字符、250 行以内。');
    if (/%%\s*\{|^\s*---/m.test(source)) throw new Error('流程图不支持配置指令或 frontmatter。');
    if (!/^\s*(?:%%[^\n]*\n\s*)*(?:flowchart|graph)\s+(?:TB|TD|BT|LR|RL)\b/.test(source)) throw new Error('仅支持 Mermaid flowchart / graph 流程图，请指定 TB 或 LR 等方向。');
    // These features can request external assets or interactive output; neither is needed in a note.
    if (/(?:^|[;\n])\s*click\s|\b(?:image|img|icon)\s*:/i.test(source) || /(?:https?:|data:|javascript:|url\s*\()/i.test(source)) throw new Error('流程图不支持链接、图片或外部资源。');
  }

  function snapshot(svg) {
    const ids = new Map();
    const elementIds = new Map();
    for (const element of svg.querySelectorAll('[id]')) {
      const id = `m${elementIds.size}`;
      elementIds.set(element, id);
      // Some layout engines repeat cluster IDs. Keep output IDs unique, and
      // resolve references to the first occurrence, as SVG itself would.
      if (!ids.has(element.id)) ids.set(element.id, id);
    }
    let count = 0;
    function visit(element) {
      if (++count > 8000) throw new Error('流程图过于复杂，请拆分后重试。');
      if (!tags.has(element.localName)) return null;
      const attrs = {};
      for (const attr of element.attributes) {
        if (geometry.has(attr.name) && attr.value.length < 64000 && !/url\s*\(|[<>]/i.test(attr.value)) attrs[attr.name] = attr.value;
      }
      if (elementIds.has(element)) attrs.id = elementIds.get(element);
      const computed = getComputedStyle(element);
      for (const name of presentation) {
        const value = computed.getPropertyValue(name).trim();
        if (value && value.length < 300 && !/url\s*\(|[<>]/i.test(value)) attrs[name] = value;
      }
      for (const name of ['marker-start', 'marker-mid', 'marker-end']) {
        const value = element.getAttribute(name) || computed.getPropertyValue(name);
        const match = /#([^\s"')]+)["']?\)$/.exec(value);
        if (match && ids.has(match[1])) attrs[name] = `url(#${ids.get(match[1])})`;
      }
      const children = [];
      for (const child of element.childNodes) {
        if (child.nodeType === Node.TEXT_NODE) children.push(child.textContent);
        else if (child.nodeType === Node.ELEMENT_NODE) {
          const clean = visit(child);
          if (clean) children.push(clean);
        }
      }
      return { tag: element.localName, attrs, children };
    }
    const tree = visit(svg);
    if (JSON.stringify(tree).length > 1000000) throw new Error('流程图结果过大，请拆分后重试。');
    return tree;
  }

  function containsDrawing(svg) {
    if (!svg.querySelector('.node,.cluster')) return true;
    const view = svg.viewBox.baseVal, ink = svg.getBBox();
    // An unmeasured graph can contain all the SVG nodes with just the padding as its viewport.
    return view.width > 2 * diagramPadding && view.height > 2 * diagramPadding &&
      ink.width > 0 && ink.height > 0 &&
      ink.x >= view.x - 1 && ink.y >= view.y - 1 &&
      ink.x + ink.width <= view.x + view.width + 1 && ink.y + ink.height <= view.y + view.height + 1;
  }

  function waitForLayout() {
    return new Promise(resolve => {
      // ResizeObserver runs after layout. A background window must also release the worker slot.
      const finish = () => { observer.disconnect(); clearTimeout(timer); resolve(); };
      const observer = new ResizeObserver(() => { if (stage.getBoundingClientRect().width) finish(); });
      const timer = setTimeout(finish, 500);
      observer.observe(stage);
    });
  }

  function notifyWhenMeasurable() {
    if (layoutObserver || stage.getBoundingClientRect().width) return;
    layoutObserver = new ResizeObserver(([entry]) => {
      if (!entry.contentRect.width) return;
      layoutObserver.disconnect();
      layoutObserver = null;
      port.postMessage({ layoutReady: true });
    });
    layoutObserver.observe(stage);
  }

  async function draw(source) {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt) await waitForLayout();
      const result = await globalThis.mermaid.render(`leafdiagram${++serial}`, source, stage);
      // Raw Mermaid output stays in this sandbox. Only a verified, allowlisted tree leaves it.
      stage.innerHTML = result.svg;
      const svg = stage.querySelector('svg');
      if (!svg) throw new Error('未生成流程图。');
      if (containsDrawing(svg)) return svg;
    }
    return null;
  }

  async function render(message) {
    const { id, source, fontSize } = message;
    if (busy) { port.postMessage({ id, error: '流程图渲染器忙，请稍后重试。' }); return; }
    busy = true;
    try {
      validate(source);
      const size = Math.max(10, Math.min(32, Number(fontSize) || 15));
      globalThis.mermaid.initialize({
        startOnLoad: false, securityLevel: 'strict', suppressErrorRendering: true,
        maxTextSize: 12000, maxEdges: 120, htmlLabels: false,
        fontFamily: 'Arial, Microsoft YaHei, Noto Sans CJK SC, sans-serif',
        theme: 'base', themeVariables: {
          fontSize: `${size}px`, background: '#ffffff',
          primaryColor: '#fff1f6', primaryTextColor: '#e36e9e', primaryBorderColor: '#e5dfe3',
          secondaryColor: '#ffffff', tertiaryColor: '#ffffff',
          mainBkg: '#fff1f6', nodeBorder: '#e5dfe3', nodeTextColor: '#e36e9e',
          lineColor: '#8b8b8b', defaultLinkColor: '#8b8b8b',
          clusterBkg: '#ffffff', clusterBorder: '#e8e8e8', titleColor: '#333333',
          edgeLabelBackground: '#ffffff'
        },
        themeCSS: '.node text,.edgeLabel text{font-weight:600}.node tspan[font-weight="normal"],.edgeLabel tspan[font-weight="normal"],.cluster-label tspan[font-weight="normal"]{font-weight:inherit}.edgeLabel text{fill:#e36e9e}.flowchart-link{stroke-width:1.2px;stroke-linecap:round;stroke-linejoin:round}.cluster-label text{fill:#333333;font-weight:500}',
        layout: 'elk',
        elk: { mergeEdges: false, nodePlacementStrategy: 'BRANDES_KOEPF' },
        flowchart: { htmlLabels: false, useMaxWidth: false, wrappingWidth: 260, padding: 20, nodeSpacing: 40, rankSpacing: 48, diagramPadding, curve: 'rounded' },
        secure: ['secure', 'securityLevel', 'startOnLoad', 'maxTextSize', 'maxEdges', 'htmlLabels', 'flowchart', 'layout', 'elk']
      });
      const svg = await draw(source);
      if (!svg) {
        port.postMessage({ id, layoutUnavailable: true, error: '流程图等待窗口完成布局。' });
        notifyWhenMeasurable();
        return;
      }
      // Cross-group connectors can pass through a group heading. A small halo
      // in the group's own background color keeps its text legible.
      for (const text of svg.querySelectorAll('.cluster-label text')) {
        const box = text.closest('.cluster')?.querySelector(':scope > rect');
        if (!box) continue;
        text.style.stroke = getComputedStyle(box).fill;
        text.style.strokeWidth = '4px';
        text.style.strokeLinejoin = 'round';
        text.style.paintOrder = 'stroke fill';
      }
      // Soften square node corners without changing explicit rounded shapes or layout.
      for (const rect of svg.querySelectorAll('.node > rect')) {
        const style = getComputedStyle(rect);
        if (!(parseFloat(style.rx) > 0) && !(parseFloat(style.ry) > 0)) {
          const radius = Math.min(22, Math.max(12, size));
          rect.setAttribute('rx', String(radius));
          rect.setAttribute('ry', String(radius));
        }
      }
      // Opaque pills keep connectors out of the text, including multiline labels.
      for (const label of svg.querySelectorAll('.edgeLabel .label')) {
        const text = label.querySelector('text');
        const rect = label.querySelector('rect.background');
        if (!text?.textContent.trim() || !rect) continue;
        const box = text.getBBox();
        const paddingX = size * 0.65, paddingY = size * 0.35;
        rect.setAttribute('x', String(box.x - paddingX));
        rect.setAttribute('y', String(box.y - paddingY));
        rect.setAttribute('width', String(box.width + paddingX * 2));
        rect.setAttribute('height', String(box.height + paddingY * 2));
        rect.setAttribute('rx', String(Math.min(18, (box.height + paddingY * 2) / 2)));
        rect.setAttribute('ry', rect.getAttribute('rx'));
        rect.style.fill = '#ffffff';
        rect.style.stroke = getComputedStyle(text).fill;
        rect.style.strokeWidth = '1px';
        rect.style.opacity = '1';
      }
      // Open arrowheads make thin connectors easier to follow; other markers keep their meaning.
      for (const marker of svg.querySelectorAll('marker')) {
        if (!/-point(?:Start|End)$/.test(marker.id)) continue;
        const arrow = marker.querySelector('path');
        if (!arrow) continue;
        const color = getComputedStyle(arrow).fill;
        arrow.setAttribute('d', marker.id.endsWith('pointEnd') ? 'M 0 0 L 10 5 L 0 10' : 'M 10 0 L 0 5 L 10 10');
        arrow.style.fill = 'none';
        arrow.style.stroke = color;
        arrow.style.strokeWidth = '1.4px';
        arrow.style.strokeLinecap = 'round';
        arrow.style.strokeLinejoin = 'round';
      }
      const tree = snapshot(svg);
      port.postMessage({ id, tree });
    } catch (error) {
      const detail = String(error?.message || error).slice(0, 350);
      port.postMessage({ id, error: `流程图无法渲染：${detail}` });
    } finally {
      stage.replaceChildren();
      busy = false;
    }
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window.parent || event.data?.type !== 'leafnote-flowchart-connect' || port || event.ports.length !== 1) return;
    port = event.ports[0];
    port.onmessage = (incoming) => {
      const message = incoming.data;
      if (!message || typeof message.id !== 'string' || message.id.length > 100) return;
      void render(message);
    };
    port.start();
    port.postMessage({ ready: true });
  });
})();
