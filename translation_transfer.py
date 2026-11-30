"""Round-trip a published edition inside an ordinary, printable PDF."""
import hashlib
import json
import math
from pathlib import Path
import re
import uuid

from pdf_backend import ApiError, timestamp
from translation_store import (CHUNK_SIZE, OPEN_STATES, TranslationSource, check_id,
                               database, encoded, language_tag)


CATALOG_KEY = 'PDFNoterTranslation'
MAX_MANIFEST = 64 * 1024 * 1024
BAD_FILE = '译本数据不完整或已损坏，请从原译本库重新导出。'


def export_manifest(source, job_id, revision, published_hash):
    with database(source) as conn:
        job = conn.execute('SELECT * FROM jobs WHERE id=?', (job_id,)).fetchone()
        summary = json.loads(job['result'] or '{}')
        origin = summary.pop('transferOrigin', [revision, published_hash])
        reports = [json.loads(row[0]) for row in conn.execute(
            'SELECT detail FROM page_results WHERE job=? ORDER BY page', (job_id,))]
        supplements = []
        for page in reports:
            if not page.get('supplementSegments'):
                continue
            for skipped in page['skipped']:
                row = conn.execute('SELECT payload,answer FROM segments WHERE job=? AND page=? AND id=?',
                                   (job_id, page['pageIndex'], skipped['id'])).fetchone()
                if row and row['answer']:
                    payload = json.loads(row['payload'])
                    supplements.append(dict(page=page['pageIndex'], id=skipped['id'], source=payload['text'],
                                            rect=payload.get('rect'), text=row['answer']))
        data = dict(version=1, sourceSha256=source.fingerprint, sourcePages=source.pages,
                    languages=[job['source'], job['target']], origin=origin, summary=summary,
                    total=job['total'], submitted=job['submitted'], reports=reports, supplements=supplements)
    validate_reports(data, source.pages)
    return data


def attach_manifest(book, data):
    payload = encoded(data).encode('utf-8')
    if len(payload) > MAX_MANIFEST:
        raise ValueError('译本处理记录过大，无法导出。')
    ref = book.get_new_xref()
    checksum = hashlib.sha256(payload).hexdigest()
    book.update_object(ref, '<< /Type /PDFNoterTranslation /SHA256 (' + checksum + ') >>')
    book.update_stream(ref, payload, compress=False)
    book.xref_set_key(book.pdf_catalog(), CATALOG_KEY, '%d 0 R' % ref)


def read_manifest(book):
    if not book.is_pdf or book.needs_pass:
        raise ValueError('请选择由 PDF Noter 导出的未加密翻译副本。')
    kind, value = book.xref_get_key(book.pdf_catalog(), CATALOG_KEY)
    if kind == 'null':
        raise ValueError('这份 PDF 没有原文签名。请更新 PDF Noter，从原译本库重新导出后再导入。')
    if kind != 'xref':
        raise ValueError(BAD_FILE)
    ref = int(value.split()[0])
    kind, length = book.xref_get_key(ref, 'Length')
    if (kind != 'int' or not 0 < int(length) <= MAX_MANIFEST or
            book.xref_get_key(ref, 'Type') != ('name', '/PDFNoterTranslation') or
            book.xref_get_key(ref, 'Filter')[0] != 'null'):
        raise ValueError(BAD_FILE)
    raw = book.xref_stream_raw(ref)
    if not raw or len(raw) != int(length) or book.xref_get_key(ref,'SHA256') != ('string',hashlib.sha256(raw).hexdigest()):
        raise ValueError(BAD_FILE)
    data = json.loads(raw)
    if not isinstance(data, dict) or data.get('version') != 1:
        raise ValueError('译本导出格式不受支持，请检查 PDF Noter 版本。')
    return data


def integer(n):
    return type(n) is int and 0 <= n < 2 ** 53


def valid_hash(value):
    return isinstance(value, str) and re.fullmatch(r'[a-f0-9]{64}', value) is not None


def validate_reports(data, pages):
    reports, supplements = data['reports'], data['supplements']
    if (not isinstance(data['summary'], dict) or not integer(data['summary'].get('layoutVersion', 1)) or
            not integer(data['total']) or not integer(data['submitted']) or data['submitted'] > data['total'] or
            not isinstance(reports, list) or len(reports) > pages or not isinstance(supplements, list)):
        raise ValueError(BAD_FILE)
    expected = {}
    previous = -1
    for report in reports:
        page = report['pageIndex']
        if not integer(page) or not previous < page < pages:
            raise ValueError(BAD_FILE)
        previous = page
        skipped, count = report.get('skipped', []), report.get('supplementSegments', 0)
        if not isinstance(skipped, list) or not integer(count) or count > len(skipped):
            raise ValueError(BAD_FILE)
        ids = set()
        for item in skipped:
            if not isinstance(item.get('id'), str) or not isinstance(item.get('reason'), str):
                raise ValueError(BAD_FILE)
            ids.add(item['id'])
        if count:
            expected[page] = [ids, count]
    used = set()
    for entry in supplements:
        page, key, rect = entry['page'], entry['id'], entry.get('rect')
        if (not integer(page) or page not in expected or key not in expected[page][0] or key in used or
                not isinstance(entry['source'], str) or not isinstance(entry['text'], str) or not entry['text'] or
                (rect is not None and (not isinstance(rect, list) or len(rect) != 4 or
                 not all(type(v) in (float,int) and math.isfinite(v) for v in rect)))):
            raise ValueError(BAD_FILE)
        used.add(key)
        expected[page][1] -= 1
    if any(count for _, count in expected.values()):
        raise ValueError(BAD_FILE)


def extract_edition(source, incoming, body):
    import fitz
    from translation_worker import validate_copy
    with fitz.open(str(incoming)) as book:
        data = read_manifest(book)
        if not valid_hash(data['sourceSha256']):
            raise ValueError(BAD_FILE)
        if data['sourceSha256'] != source.fingerprint:
            raise ValueError('原文内容不一致，无法导入此译本。请选择与导出时原文完全相同的 PDF。')
        size = data['bodyBytes']
        if (data['sourcePages'] != source.pages or not integer(data['appendixPages']) or
                len(book) != source.pages + data['appendixPages'] or not integer(size) or
                not 0 < size < incoming.stat().st_size or not valid_hash(data['bodySha256'])):
            raise ValueError(BAD_FILE)
    first, second = data['languages']
    data['languages'] = [language_tag(first), language_tag(second)]
    revision, original_hash = data['origin']
    check_id(revision)
    if data['languages'][0] == data['languages'][1] or not valid_hash(original_hash):
        raise ValueError(BAD_FILE)
    validate_reports(data, source.pages)
    # The first PDF revision is the exact reader edition. The incremental revision
    # adds only the portable record and printable appendix, outside reader geometry.
    digest = hashlib.sha256()
    with incoming.open('rb') as src, body.open('xb') as dst:
        while size:
            block = src.read(min(size, CHUNK_SIZE))
            if not block:
                raise ValueError(BAD_FILE)
            dst.write(block)
            digest.update(block)
            size -= len(block)
    if digest.hexdigest() != data['bodySha256']:
        raise ValueError(BAD_FILE)
    validate_copy(source, body)
    return data


def import_edition(config, folder):
    import fitz
    from translation_worker import check_stamp, verified_stamp
    source = TranslationSource(Path(config['source']), config['fingerprint'], config['pages'])
    stamp = verified_stamp(source)
    body = folder / 'reader.pdf'
    try:
        data = extract_edition(source, Path(config['upload']), body)
    except fitz.FileDataError as exc:
        raise ValueError('无法读取译本 PDF，请从原译本库重新导出。') from exc
    except (KeyError, IndexError, TypeError, AttributeError, UnicodeError, json.JSONDecodeError, RecursionError) as exc:
        raise ValueError(BAD_FILE) from exc
    first, second = data['languages']
    answer = dict(sourceLanguage=first, targetLanguage=second)
    expected = config.get('replaceRevision')
    if expected is not None:
        check_id(expected)
    with database(source, write=True, create=True) as conn:
        check_stamp(source, stamp)
        existing = conn.execute('SELECT v.revision,v.sha256,j.result FROM variants v JOIN jobs j ON j.id=v.job '
                                'WHERE v.source=? AND v.target=?', (first,second)).fetchone()
        if existing:
            old_origin = json.loads(existing['result'] or '{}').get('transferOrigin', [existing['revision'],existing['sha256']])
            if old_origin == data['origin']:
                return dict(answer, state='unchanged', revision=existing['revision'])
        if conn.execute("SELECT 1 FROM jobs WHERE source=? AND target=? AND state!='prepared' AND state IN " + OPEN_STATES,
                        (first,second)).fetchone():
            raise ApiError('此语言方向有尚未完成的翻译任务，请完成或取消后再导入。', 409)
        if expected and (not existing or expected != existing['revision']):
            raise ApiError('现有译本在确认期间发生了变化，请重新选择要导入的文件。', 409)
        if existing and not expected:
            return dict(answer, state='confirm', revision=existing['revision'])
        job, revision, now = uuid.uuid4().hex, uuid.uuid4().hex, timestamp()
        # A prompt prepared before this import did not authorize replacing this edition.
        conn.execute("UPDATE jobs SET state='cancelled',updated=? WHERE source=? AND target=? AND state='prepared'",
                     (now,first,second))
        summary = dict(data['summary'], transferOrigin=data['origin'])
        conn.execute("INSERT INTO jobs(id,source,target,state,generation,created,updated,result,scanned,built,total,submitted) "
                     "VALUES(?,?,?,'ready',?,?,?,?,?,?,?,?)",
                     (job,first,second,revision,now,now,encoded(summary),source.pages,source.pages,data['total'],data['submitted']))
        conn.executemany('INSERT INTO page_results VALUES(?,?,?)',
                         ((job,p['pageIndex'],encoded(p)) for p in data['reports']))
        conn.executemany('INSERT INTO segments(job,page,ordinal,id,payload,answer) VALUES(?,?,?,?,?,?)',
                         ((job,e['page'],i,e['id'],encoded(dict(text=e['source'],rect=e.get('rect'))),e['text'])
                          for i,e in enumerate(data['supplements'])))
        with body.open('rb') as stream:
            conn.executemany('INSERT INTO pdf_chunks VALUES(?,?,?)',
                             ((revision,i,b) for i,b in enumerate(iter(lambda:stream.read(CHUNK_SIZE),b''))))
        conn.execute('INSERT OR REPLACE INTO variants VALUES(?,?,?,?,?,?,?)',
                     (first,second,revision,job,data['bodyBytes'],data['bodySha256'],now))
        if existing:
            conn.execute('DELETE FROM pdf_chunks WHERE generation=?', (existing['revision'],))
        check_stamp(source, stamp)
    return dict(answer, state='imported', revision=revision)
