const assert = require('node:assert/strict');

async function checkEditorStructures(page) {
  const result = await page.evaluate(async () => {
    const { createAnnotationEditor } = await import('/annotation-editor.js');
    const box = document.createElement('div');
    document.body.append(box);
    const errors = [];
    const api = createAnnotationEditor(box, { onError: (error) => errors.push(error.message) });
    try {
      api.edit({
        id: 'grid-fixture',
        type: 'text',
        comment: '',
        commentSource: '<p>开头</p>',
        position: { x: 8, y: 80 }
      });
      const field = box.querySelector('.rich-editor');
      field.focus();
      const sel = document.getSelection(),
        range = document.createRange();
      range.selectNodeContents(field.querySelector('p'));
      range.collapse(false);
      sel.removeAllRanges();
      sel.addRange(range);
      const paste = (html, text) => {
        const data = new DataTransfer();
        data.setData('text/html', html);
        data.setData('text/plain', text);
        field.dispatchEvent(
          new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true })
        );
      };
      paste('<table><tr><th colspan="2">名称</th></tr><tr><td><b>甲</b></td><td>7</td></tr></table>', '名称');
      const table = () => field.querySelector('table');
      const width = Array.from(table().rows, (r) => r.cells.length);
      const selectCell = (y, x) => {
        field.focus();
        const r = document.createRange();
        r.selectNodeContents(table().rows[y].cells[x]);
        r.collapse(true);
        sel.removeAllRanges();
        sel.addRange(r);
      };
      selectCell(1, 1);
      field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
      const addedRows = table().rows.length;
      selectCell(2, 0);
      paste('', '乙\t9\n丙\t11');
      const literalCell = table().rows[2].cells[0].textContent;
      const literalRows = table().rows.length;
      field.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true })
      );
      selectCell(2, 0);
      paste('', '| 乙 | 9 |\n| --- | --- |\n| 丙 | 11 |');
      const values = Array.from(table().rows, (r) => Array.from(r.cells, (c) => c.textContent));
      const saved = api.read();
      field.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true })
      );
      const undone = table().rows.length;
      field.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'z',
          ctrlKey: true,
          shiftKey: true,
          bubbles: true,
          cancelable: true
        })
      );
      const redone = api.read();
      api.edit({ ...saved, id: 'reopened-grid' });
      const reopened = api.read();
      api.edit({ id: 'multi', type: 'text', commentSource: '<p>一行</p><pre>literal</pre><p>二行</p>' });
      const edit = box.querySelector('.rich-editor');
      edit.focus();
      const first = edit.firstChild,
        last = edit.lastChild,
        r = document.createRange();
      r.setStart(first.firstChild, 0);
      r.setEnd(last.firstChild, 2);
      sel.removeAllRanges();
      sel.addRange(r);
      edit.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'b', ctrlKey: true, cancelable: true, bubbles: true })
      );
      const multi = api.read();
      api.edit({ id: 'heading', type: 'text', commentSource: '<h2>标题</h2>' });
      const heading = box.querySelector('.rich-editor');
      heading.focus();
      const prefix = heading.querySelector('[data-leafnote-md-heading-token]').firstChild;
      const replacement = document.createRange();
      replacement.setStart(prefix, 0);
      replacement.setEnd(prefix, 2);
      sel.removeAllRanges();
      sel.addRange(replacement);
      const data = new DataTransfer();
      data.setData('text/plain', '#');
      heading.dispatchEvent(
        new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true })
      );
      const changedHeading = api.read().commentHtml;
      return { width, addedRows, literalCell, literalRows, values, saved, undone, redone, reopened, multi, changedHeading, errors };
    } finally {
      api.destroy();
      box.remove();
    }
  });
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.width, [2, 2]);
  assert.equal(result.addedRows, 3);
  assert.equal(result.literalRows, 3);
  assert.equal(result.literalCell, '乙\t9\n丙\t11');
  assert.deepEqual(result.values.slice(-2), [
    ['乙', '9'],
    ['丙', '11']
  ]);
  assert.equal(result.undone, 3);
  assert.match(result.saved.commentHtml, /<strong>甲<\/strong>/);
  assert.equal(result.saved.commentSource, result.redone.commentSource);
  assert.equal(result.saved.commentHtml, result.reopened.commentHtml);
  assert.equal(result.changedHeading, '<h1>标题</h1>');
  assert.match(
    result.multi.commentHtml,
    /<p><strong>一行<\/strong><\/p><pre>literal<\/pre><p><strong>二行<\/strong><\/p>/
  );
}

module.exports = { checkEditorStructures };
