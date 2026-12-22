"""Exchange only published editions, including their readable overflow supplements."""
import hashlib
import json
import uuid
from pathlib import Path

from pdf_backend import timestamp
from translation_store import CHUNK_SIZE, OPEN_STATES, check_id, database, encoded, language_tag
from translation_transfer import export_manifest, validate_reports, valid_hash


def edition_metadata(source, row):
    langs = [language_tag(row[k]) for k in ('source', 'target')]
    key = '--'.join(langs)
    record = export_manifest(source, row['job'], row['revision'], row['sha256'])
    # The original's identity comes from the parent snapshot. An OCR upgrade
    # preserves the edition when page geometry remains identical.
    for field in ('sourceSha256', 'sourcePages', 'languages', 'version'):
        record.pop(field)
    meta = dict(sha256=row['sha256'], bytes=row['bytes'], record=record)
    validate_meta(key, meta, source.pages)
    return key, meta


def capture_editions(source, tree):
    editions = {}
    if not source.database.is_file():
        return editions
    with database(source) as conn:
        for row in conn.execute('SELECT * FROM variants ORDER BY source,target'):
            key,meta = edition_metadata(source,row)
            digest, size = hashlib.sha256(), 0
            dest = tree / 'translations' / (key + '.pdf')
            dest.parent.mkdir(exist_ok=True)
            with dest.open('xb') as out:
                for i, chunk in enumerate(conn.execute('SELECT seq,data FROM pdf_chunks WHERE generation=? ORDER BY seq', (row['revision'],))):
                    if chunk['seq'] != i:
                        raise ValueError('译本缺少分块')
                    out.write(chunk['data'])
                    digest.update(chunk['data'])
                    size += len(chunk['data'])
            if size != row['bytes'] or digest.hexdigest() != row['sha256']:
                raise ValueError('正式译本内容校验失败')
            editions[key] = meta
    return editions


def validate_meta(key, meta, pages):
    langs = key.split('--')
    if (len(langs) != 2 or langs[0] == langs[1] or [language_tag(tag) for tag in langs] != langs
            or not isinstance(meta, dict) or set(meta) != {'sha256','bytes','record'}
            or not valid_hash(meta['sha256']) or type(meta['bytes']) is not int or meta['bytes'] < 1):
        raise ValueError('无效的已发布译本')
    data = meta['record']
    if set(data) != {'origin','reports','supplements','summary','total','submitted'}:
        raise ValueError('无效的译本处理记录')
    origin, sha = data['origin']
    check_id(origin)
    if not valid_hash(sha):
        raise ValueError('无效的译本来源')
    validate_reports(data, pages)


def apply_editions(conn, tree, desired, current, pages):
    """Caller owns an IMMEDIATE transaction. Private/unfinished jobs are preserved."""
    for key in sorted(desired.keys() | current.keys()):
        if desired.get(key) == current.get(key):
            continue
        langs = key.split('--')
        if conn.execute('SELECT 1 FROM jobs WHERE source=? AND target=? AND state IN '+OPEN_STATES+
                        " AND state!='prepared'", langs).fetchone():
            raise ValueError('此语言方向有未完成的翻译任务，请先完成或取消')
        old = conn.execute('SELECT revision FROM variants WHERE source=? AND target=?', langs).fetchone()
        if old:
            conn.execute('DELETE FROM variants WHERE source=? AND target=?', langs)
            conn.execute('DELETE FROM pdf_chunks WHERE generation=?', (old['revision'],))
        if key not in desired:
            continue
        meta = desired[key]
        data = meta['record']
        job, revision, now = uuid.uuid4().hex, uuid.uuid4().hex, timestamp()
        result = dict(data['summary'], transferOrigin=data['origin'])
        conn.execute("INSERT INTO jobs(id,source,target,state,generation,created,updated,result,scanned,built,total,submitted) "
                     "VALUES(?,?,?,'ready',?,?,?,?,?,?,?,?)",
                     (job,*langs,revision,now,now,encoded(result),pages,pages,data['total'],data['submitted']))
        conn.executemany('INSERT INTO page_results VALUES(?,?,?)', ((job,r['pageIndex'],encoded(r)) for r in data['reports']))
        conn.executemany('INSERT INTO segments(job,page,ordinal,id,payload,answer) VALUES(?,?,?,?,?,?)',
                         ((job,e['page'],i,e['id'],encoded(dict(text=e['source'],rect=e.get('rect'))),e['text'])
                          for i,e in enumerate(data['supplements'])))
        with (Path(tree)/'translations'/(key+'.pdf')).open('rb') as stream:
            conn.executemany('INSERT INTO pdf_chunks VALUES(?,?,?)',
                             ((revision,i,chunk) for i,chunk in enumerate(iter(lambda:stream.read(CHUNK_SIZE),b''))))
        conn.execute('INSERT INTO variants VALUES(?,?,?,?,?,?,?)', (*langs,revision,job,meta['bytes'],meta['sha256'],now))
