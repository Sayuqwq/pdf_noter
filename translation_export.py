"""Produce a standalone reading copy of one published translation revision."""
from contextlib import contextmanager
from html import escape
from itertools import groupby
import json
import os
import re
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import threading
import uuid

from owned_process import start_owned_helper
from pdf_backend import ApiError, digest_file
from translation_store import TranslationSource, database
from translation_transfer import attach_manifest, export_manifest


def supplement_paragraph(text):
    # The proportional PDF font shapes "fi" as a ligature. Render technical
    # identifiers in monospace so copying a function name returns its exact spelling.
    pieces = []
    end = 0
    for match in re.finditer(r'[A-Za-z_][A-Za-z_0-9]*(?:\(\))?', text):
        token = match.group()
        if '_' not in token and not token.endswith('()'):
            continue
        pieces.extend((escape(text[end:match.start()]), '<code>', escape(token), '</code>'))
        end = match.end()
    pieces.append(escape(text[end:]))
    return '<p>' + ''.join(pieces).replace('\n', '<br>') + '</p>'


def append_supplements(target, supplements, folder):
    if not supplements:
        return
    import fitz
    page_box = fitz.paper_rect('a4')
    text_box = page_box + (42, 42, -42, -48)
    appendix = folder / 'appendix.pdf'
    # One story per original page. A long paragraph can flow onto several
    # physical pages; the page reference is repeated separately on each one.
    references = []
    with fitz.DocumentWriter(str(appendix)) as writer:
        for index, entries in groupby(supplements, key=lambda entry: entry['page']):
            text = ''.join(supplement_paragraph(entry['text']) for entry in entries)
            story = fitz.Story(html=text, user_css='body{font-family:sans-serif;font-size:11pt} code{font-family:monospace}')
            more = True
            while more:
                device = writer.begin_page(page_box)
                more, filled = story.place(text_box)
                if more and filled.is_empty:
                    raise ValueError('补充译文无法分页。')
                story.draw(device)
                writer.end_page()
                references.append(index + 1)
    if references:
        with fitz.open(str(appendix)) as extra:
            for page, number in zip(extra, references):
                page.insert_text((42, 27), '补充译文 · 原文第 %d 页' % number, fontsize=10, fontname='china-s')
            target.insert_pdf(extra)


def build_export(config, folder):
    import fitz
    from translation_reflow import repair_page
    from translation_worker import check_stamp, verified_stamp
    source = TranslationSource(Path(config['source']), config['fingerprint'], config['pages'])
    stamp = verified_stamp(source)
    published = Path(config['published'])
    result = folder / 'export.pdf'
    with fitz.open(str(published)) as book:
        if len(book) != source.pages:
            raise ValueError('译本页数与原文不符。')
        changed = False
        if config['layout'] < 2:
            with fitz.open(str(source.path)) as original:
                for index in range(source.pages):
                    blob = repair_page(original[index], book[index], config['from'], config['to'])
                    if not blob:
                        continue
                    # Keep the original page object, links, rotation and bookmark
                    # destinations. Graft only the verified replacement display list.
                    with fitz.open(stream=blob, filetype='pdf') as repaired:
                        book.insert_pdf(repaired, links=False, annots=False)
                    old, new = book.page_xref(index), book.page_xref(len(book)-1)
                    for key in ('Resources', 'Contents'):
                        book.xref_set_key(old, key, book.xref_get_key(new, key)[1])
                    book.delete_page(len(book)-1)
                    changed = True
        if changed or not book.can_save_incrementally():
            book.save(str(result), garbage=2, deflate=True)
        else:
            shutil.copyfile(str(published), str(result))
    data = export_manifest(source, config['job'], config['revision'], config['publishedHash'])
    data.update(bodyBytes=result.stat().st_size, bodySha256=digest_file(result))
    with fitz.open(str(result)) as book:
        append_supplements(book, data['supplements'], folder)
        data['appendixPages'] = len(book) - source.pages
        attach_manifest(book, data)
        book.saveIncr()
    check_stamp(source, stamp)


def launch_transfer(config, folder):
    request = folder / 'request.json'
    request.write_text(json.dumps(config), encoding='utf-8')
    command = ([sys.executable, '--translation-worker'] if getattr(sys, 'frozen', False)
               else [sys.executable, str(Path(__file__).with_name('translation_worker.py'))])
    flags = subprocess.CREATE_NO_WINDOW | subprocess.BELOW_NORMAL_PRIORITY_CLASS if os.name == 'nt' else 0
    return start_owned_helper(command + [str(request)], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                              stderr=subprocess.DEVNULL, creationflags=flags)


class TranslationExports:
    def __init__(self, jobs):
        self.jobs = jobs
        self.lock = threading.RLock()
        self.items = {}
        self.closed = False

    def start(self, document_id, revision):
        with self.lock:
            if self.closed:
                raise ApiError('阅读器正在关闭。', 503)
            for key, item in self.items.items():
                if item['identity'] == (document_id, revision) and item['state'] == 'preparing':
                    return {'id': key}
            if sum(i['state'] == 'preparing' for i in self.items.values()) >= 2:
                raise ApiError('已有两个译本正在准备导出。', 409)
            key = uuid.uuid4().hex
            item = self.items[key] = dict(identity=(document_id, revision), state='preparing',
                directory=tempfile.TemporaryDirectory(prefix='pdfnoter-translation-'), process=None, readers=0)
            item['thread'] = threading.Thread(target=self._prepare, args=(key, item), daemon=True)
            item['thread'].start()
            return {'id': key}

    def _prepare(self, key, item):
        document_id, revision = item['identity']
        folder = Path(item['directory'].name)
        try:
            source = self.jobs._source(document_id)
            with database(source) as conn:
                row = conn.execute('SELECT v.*,j.result FROM variants v JOIN jobs j ON j.id=v.job WHERE revision=?',
                                   (revision,)).fetchone()
            if not row:
                raise ApiError('所选译本已被替换，请重新选择。', 404)
            with self.jobs.open_variant(document_id, revision) as published:
                summary = json.loads(row['result'] or '{}')
                config = dict(mode='export', source=str(source.path), published=str(published),
                              fingerprint=source.fingerprint, pages=source.pages, job=row['job'],
                              revision=revision, publishedHash=row['sha256'],
                              layout=2 if summary.get('transferOrigin') else summary.get('layoutVersion', 1),
                              **{'from': row['source'], 'to': row['target']})
                with self.lock:
                    if self.closed:
                        return
                    process = item['process'] = launch_transfer(config, folder)
                if process.wait() or not (folder / 'export.pdf').is_file():
                    error = folder / 'error.txt'
                    raise ValueError(error.read_text(encoding='utf-8') if error.is_file() else '译本导出进程未完成。')
            with self.lock:
                item.update(state='ready', filename='%s.%s-%s.pdf' % (source.path.stem, row['source'], row['target']))
        except Exception as exc:
            with self.lock:
                item.update(state='failed', error=str(exc))
        finally:
            with self.lock:
                item['process'] = None
                if not self.closed:
                    timer = item['timer'] = threading.Timer(300, self._discard, (key,))
                    timer.daemon = True
                    timer.start()

    def _get(self, document_id, revision, key):
        item = self.items.get(key)
        if not item or item['identity'] != (document_id, revision):
            raise ApiError('导出已过期，请再次导出。', 404)
        return item

    def status(self, document_id, revision, key):
        with self.lock:
            item = self._get(document_id, revision, key)
            return {name: item[name] for name in ('state','filename','error') if name in item}

    @contextmanager
    def download(self, document_id, revision, key):
        with self.lock:
            item = self._get(document_id, revision, key)
            if item['state'] != 'ready':
                raise ApiError('译本还未准备好。', 409)
            item['readers'] += 1
        try:
            yield Path(item['directory'].name) / 'export.pdf', item['filename']
        finally:
            with self.lock:
                item['readers'] -= 1
            self._discard(key)

    def _discard(self, key):
        with self.lock:
            item = self.items.get(key)
            if not item or item['readers']:
                return
            del self.items[key]
            if 'timer' in item:
                item['timer'].cancel()
        item['directory'].cleanup()

    def close(self):
        with self.lock:
            self.closed = True
            items = list(self.items.items())
            for _, item in items:
                if item['process'] and item['process'].poll() is None:
                    item['process'].kill()
        for key, item in items:
            item['thread'].join()
            self._discard(key)
