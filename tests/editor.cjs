const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const {chromium} = require('playwright');
const root = path.resolve(__dirname, '../web');

(async () => {
  const server = http.createServer((request, response) => {
    if (request.url === '/') { response.setHeader('Content-Type', 'text/html'); response.end('<link rel="stylesheet" href="/annotation-editor.css"><div id="host"></div><div id="read"></div>'); return; }
    const target = path.resolve(root, '.' + request.url.split('?')[0]);
    if (!target.startsWith(root + path.sep)) { response.writeHead(403).end(); return; }
    try { response.setHeader('Content-Type', target.endsWith('.js') ? 'text/javascript' : 'text/css'); response.end(fs.readFileSync(target)); }
    catch { response.writeHead(404).end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  let browser;
  try {
    browser = await chromium.launch({headless: true, channel: process.env.PDF_NOTER_BROWSER || 'chrome'});
    const context = await browser.newContext();
    const page = await context.newPage(); const errors = []; page.on('pageerror', error => errors.push(error.message));
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    const result = await page.evaluate(async () => {
      const {createAnnotationEditor,renderAnnotationContent} = await import('/annotation-editor.js');
      const changes = [], failures = [];
      const editor = createAnnotationEditor(document.querySelector('#host'), {onChange: record => changes.push(record), onError: error => failures.push(error.message)});
      const record = {id: 'original', type: 'highlight', pageIndex: 2, rects: [[.1,.2,.3,.04]], position: {x: 32,y: 160}, quote: 'Original PDF words', comment: 'Thought', commentHtml: '<p>Thought</p>', commentSource: '<p>Thought</p>', color: '#c0ffb8', style: 'light'};
      editor.edit(record);
      const automatic = editor.read();
      const mode = document.querySelector('[aria-label="原文字色"]'), custom = document.querySelector('[aria-label="自定义原文字色"]');
      const modes = [];
      for (const value of ['#000000','#ffffff','custom','auto']) {
        mode.value = value; mode.dispatchEvent(new Event('change', {bubbles:true}));
        if (value === 'custom') { custom.value = '#3689ab'; custom.dispatchEvent(new Event('input', {bubbles:true})); }
        modes.push({mode:value,read:editor.read(),customHidden:custom.hidden});
        await new Promise(resolve => setTimeout(resolve,340));
      }
      mode.value = 'custom'; mode.dispatchEvent(new Event('change',{bubbles:true})); custom.value = '#d17f33'; custom.dispatchEvent(new Event('input',{bubbles:true}));
      editor.edit({...record,id:'second',textColor:'#ABCDEF'}); // Must flush original before replacing its session.
      const hydratedCustom = {value:custom.value,mode:mode.value,read:editor.read()};
      editor.focus(); const field = document.querySelector('.rich-editor');
      const data = new DataTransfer(); data.setData('text/html','<p><strong>Safe bold</strong><script>bad()</script><img src=x></p>'); data.setData('text/plain','Safe bold');
      field.dispatchEvent(new ClipboardEvent('paste',{clipboardData:data,bubbles:true,cancelable:true}));
      const pasted = editor.read(); renderAnnotationContent(document.querySelector('#read'),pasted);
      const readingHtml = document.querySelector('#read').innerHTML;
      editor.destroy();
      return {record,automatic,modes,changes,hydratedCustom,pasted,readingHtml,failures};
    });
    assert.deepEqual(result.automatic,result.record);
    assert.deepEqual(result.modes.map(item=>item.read.textColor),['#000000','#ffffff','#3689ab','auto']);
    assert.deepEqual(result.modes.map(item=>item.customHidden),[true,true,false,true]);
    for (const mode of result.modes) { assert.deepEqual(mode.read.rects,result.record.rects); assert.deepEqual(mode.read.position,result.record.position); assert.equal(mode.read.commentSource,result.automatic.commentSource); }
    assert.ok(result.changes.some(record=>record.id==='original'&&record.textColor==='#d17f33'),'Switch must flush custom ink color for the previous note');
    assert.equal(result.hydratedCustom.mode,'custom'); assert.equal(result.hydratedCustom.value,'#abcdef'); assert.equal(result.hydratedCustom.read.textColor,'#ABCDEF');
    assert.match(result.pasted.commentHtml,/<strong>Safe bold<\/strong>/); assert.doesNotMatch(result.readingHtml,/<img|<script/);
    assert.deepEqual(result.failures,[]); assert.deepEqual(errors,[]);
    await require('./editor-structures.cjs').checkEditorStructures(page);
    console.log('PASS annotation editor: auto/black/white/custom text color, hydration, switch flush, unchanged PDF geometry/source, safe rich paste');
  } finally { await browser?.close(); await new Promise(resolve=>server.close(resolve)); }
})().catch(error=>{console.error(error);process.exitCode=1;});
