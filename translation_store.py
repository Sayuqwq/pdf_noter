"""The portable, PDF-adjacent translation library. No annotation data lives here."""
from contextlib import contextmanager
from dataclasses import dataclass
import hashlib
import json
from pathlib import Path
import re
import sqlite3
import time
import uuid

from pdf_backend import ApiError, timestamp


APPLICATION_ID = 0x504E5452  # PNTR
SCHEMA_VERSION = 1
CHUNK_SIZE = 1024 * 1024
BATCH_SEGMENTS = 24
BATCH_CHARACTERS = 10000
OPEN_STATES = "('prepared','active','assembling','paused')"
RUNNING_STATES = "('active','assembling')"
TERMINAL_STATES = ('ready', 'empty', 'failed', 'cancelled')
SCHEMA = (
    'CREATE TABLE identity(fingerprint TEXT NOT NULL, pages INTEGER NOT NULL)',
    '''CREATE TABLE jobs(id TEXT PRIMARY KEY, source TEXT NOT NULL, target TEXT NOT NULL,
       state TEXT NOT NULL, scanned INTEGER NOT NULL DEFAULT 0, built INTEGER NOT NULL DEFAULT 0,
       total INTEGER NOT NULL DEFAULT 0, submitted INTEGER NOT NULL DEFAULT 0,
       owner TEXT, owner_pid INTEGER, owner_host TEXT, heartbeat REAL,
       generation TEXT NOT NULL UNIQUE, created TEXT NOT NULL, updated TEXT NOT NULL,
       result TEXT, error TEXT)''',
    'CREATE UNIQUE INDEX one_open_job ON jobs((1)) WHERE state IN ' + OPEN_STATES,
    '''CREATE TABLE segments(job TEXT NOT NULL, page INTEGER NOT NULL, ordinal INTEGER NOT NULL,
       id TEXT NOT NULL, payload TEXT NOT NULL, batch TEXT, answer TEXT, kept INTEGER NOT NULL DEFAULT 0,
       PRIMARY KEY(job,page,ordinal), UNIQUE(job,id))''',
    'CREATE INDEX unassigned ON segments(job,page,ordinal) WHERE batch IS NULL',
    'CREATE INDEX batch_members ON segments(job,batch) WHERE batch IS NOT NULL',
    '''CREATE TABLE batches(id TEXT PRIMARY KEY, job TEXT NOT NULL, receipt TEXT)''',
    'CREATE UNIQUE INDEX one_outstanding ON batches(job) WHERE receipt IS NULL',
    '''CREATE TABLE variants(source TEXT NOT NULL, target TEXT NOT NULL, revision TEXT UNIQUE NOT NULL,
       job TEXT NOT NULL, bytes INTEGER NOT NULL, sha256 TEXT NOT NULL, updated TEXT NOT NULL,
       PRIMARY KEY(source,target))''',
    '''CREATE TABLE pdf_chunks(generation TEXT NOT NULL, seq INTEGER NOT NULL, data BLOB NOT NULL,
       PRIMARY KEY(generation,seq)) WITHOUT ROWID''',
    '''CREATE TABLE page_results(job TEXT NOT NULL, page INTEGER NOT NULL, detail TEXT NOT NULL,
       PRIMARY KEY(job,page)) WITHOUT ROWID''',
)


def encoded(value):
    return json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(',', ':'), sort_keys=True)


def language_tag(value):
    if not isinstance(value, str) or len(value) > 40 or not re.fullmatch(r'[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*', value):
        raise ApiError('请选择有效的源语言和目标语言。')
    parts = value.split('-')
    return '-'.join([parts[0].lower()] + [p.title() if len(p) == 4 and p.isalpha() else
                    p.upper() if len(p) == 2 and p.isalpha() else p.lower() for p in parts[1:]])


def check_id(value):
    if not isinstance(value, str) or not re.fullmatch('[a-f0-9]{32}', value):
        raise ApiError('译本或翻译任务编号无效。')
    return value


@dataclass(frozen=True)
class TranslationSource:
    path: Path
    fingerprint: str
    pages: int

    @property
    def database(self):
        return self.path.with_name(self.path.name + '.translations.db')


@contextmanager
def database(source, write=False, create=False):
    """Readers never create a library. Only initialize a new/empty database on user request."""
    path = source.database
    mode = 'rwc' if create else ('rw' if write else 'ro')
    conn = None
    try:
        conn = sqlite3.connect(path.as_uri() + '?mode=' + mode, uri=True, timeout=4, isolation_level=None)
        conn.row_factory = sqlite3.Row
        conn.execute('PRAGMA trusted_schema=OFF')
        conn.execute('BEGIN IMMEDIATE' if write else 'BEGIN')
        app_id = conn.execute('PRAGMA application_id').fetchone()[0]
        version = conn.execute('PRAGMA user_version').fetchone()[0]
        if create and app_id == 0 and version == 0 and not conn.execute('SELECT 1 FROM sqlite_master LIMIT 1').fetchone():
            for statement in SCHEMA:
                conn.execute(statement)
            conn.execute('INSERT INTO identity VALUES (?,?)', (source.fingerprint, source.pages))
            conn.execute('PRAGMA application_id=' + str(APPLICATION_ID))
            conn.execute('PRAGMA user_version=' + str(SCHEMA_VERSION))
        elif (app_id, version) != (APPLICATION_ID, SCHEMA_VERSION):
            raise ApiError('这份译本库的格式或版本不受支持。', 409)
        identity = conn.execute('SELECT fingerprint,pages FROM identity').fetchone()
        if not identity or tuple(identity) != (source.fingerprint, source.pages):
            raise ApiError('译本库与当前 PDF 内容不匹配。', 409)
        yield conn
        conn.commit()
    except sqlite3.Error as error:
        raise ApiError('无法访问 PDF 旁的译本库：' + str(error), 409 if path.exists() else 503) from error
    finally:
        if conn is not None:
            conn.close()  # Also rolls back any unfinished transaction.


def reclaim_free_pages(source, minimum=1):
    """VACUUM only after publication. Busy locks or low space defer the reclaim."""
    try:
        with database(source) as conn:
            free = conn.execute('PRAGMA freelist_count').fetchone()[0] * conn.execute('PRAGMA page_size').fetchone()[0]
        if free >= minimum:
            with database(source,write=True) as conn:
                conn.commit()
                conn.execute('PRAGMA busy_timeout=500')
                conn.execute('VACUUM')
    except ApiError:
        return False
    return True


def job_row(conn, job_id):
    row = conn.execute('SELECT * FROM jobs WHERE id=?', (check_id(job_id),)).fetchone()
    if not row:
        raise ApiError('当前 PDF 没有这个翻译任务。', 404)
    return row


def job_layout(row):
    return (json.loads(row['result']) if row['result'] else {}).get('layoutVersion', 1)


def job_info(row, pages):
    return {'jobId':row['id'], 'sourceLanguage':row['source'], 'targetLanguage':row['target'],
            'layoutVersion':job_layout(row),
            'state':row['state'], 'pageCount':pages, 'processedPages':row['scanned'],
            'builtPages':row['built'], 'totalSegments':row['total'], 'submittedSegments':row['submitted'],
            'revision':row['generation'] if row['state'] == 'ready' else None,
            'updatedAt':row['updated'], 'result':json.loads(row['result']) if row['result'] and row['state'] in ('ready','empty') else None,
            'error':row['error']}


def create_job(source, source_lang, target_lang, replace):
    first, second = language_tag(source_lang), language_tag(target_lang)
    if first == second:
        raise ApiError('源语言和目标语言必须不同。')
    if type(replace) is not bool:
        raise ApiError('重译确认参数无效。')
    with database(source, write=True, create=True) as conn:
        ongoing = conn.execute('SELECT * FROM jobs WHERE state IN ' + OPEN_STATES).fetchone()
        if ongoing and (ongoing['source'], ongoing['target']) == (first, second):
            return job_info(ongoing, source.pages)
        if ongoing and ongoing['state'] != 'prepared':
            raise ApiError('这份 PDF 已有进行中的翻译，请先完成或取消当前任务。', 409)
        existing = conn.execute('SELECT job FROM variants WHERE source=? AND target=?', (first,second)).fetchone()
        if existing and not replace:
            raise ApiError('这个语言方向已有译本。重新翻译前请确认替换。', 409)
        if ongoing:
            conn.execute("UPDATE jobs SET state='cancelled',updated=? WHERE id=?", (timestamp(),ongoing['id']))
        identifier = uuid.uuid4().hex
        now = timestamp()
        config = {'layoutVersion':3}
        if existing:
            config['reviewFromJob'] = existing['job']
        conn.execute('INSERT INTO jobs(id,source,target,state,generation,created,updated,result) VALUES(?,?,?,?,?,?,?,?)',
                     (identifier, first, second, 'prepared', uuid.uuid4().hex, now, now, encoded(config)))
        return job_info(job_row(conn, identifier), source.pages)


def variants(conn, pages):
    return [{'sourceLanguage':r['source'], 'targetLanguage':r['target'], 'revision':r['revision'],
             'jobId':r['job'], 'updatedAt':r['updated'], 'pageCount':pages, 'bytes':r['bytes'],
             'result':json.loads(r['result'])} for r in conn.execute(
                 'SELECT v.*,j.result FROM variants v JOIN jobs j ON j.id=v.job ORDER BY v.updated DESC')]


def next_batch(conn, job, pages):
    row = conn.execute('SELECT id FROM batches WHERE job=? AND receipt IS NULL', (job['id'],)).fetchone()
    batch_id = row[0] if row else None
    segments = []
    if batch_id:
        segments = [json.loads(r[0]) for r in conn.execute('SELECT payload FROM segments WHERE job=? AND batch=? AND answer IS NULL AND kept=0 ORDER BY page,ordinal', (job['id'],batch_id))]
    else:
        characters = 0
        for row in conn.execute('SELECT payload FROM segments WHERE job=? AND batch IS NULL ORDER BY page,ordinal LIMIT ?', (job['id'],BATCH_SEGMENTS)):
            entry = json.loads(row[0])
            size = sum(len(entry.get(k,'')) for k in ('text','context','before','after')) + sum(
                len(gap['source']) for gap in entry.get('priorGaps',[]))
            if segments and characters + size > BATCH_CHARACTERS:
                break
            segments.append(entry)
            characters += size
        if segments:
            batch_id = uuid.uuid4().hex
            conn.execute('INSERT INTO batches VALUES(?,?,NULL)', (batch_id, job['id']))
            conn.executemany('UPDATE segments SET batch=? WHERE job=? AND id=?',
                             ((batch_id, job['id'], s['id']) for s in segments))
    return dict(job_info(job,pages), batchId=batch_id, segments=segments,
                done=job['scanned'] == pages and job['submitted'] == job['total'])


def submit_batch(conn, job, pages, batch_id, entries):
    row = conn.execute('SELECT receipt FROM batches WHERE id=? AND job=?', (check_id(batch_id),job['id'])).fetchone()
    if row is None:
        raise ApiError('批次不属于此翻译任务。', 409)
    if type(entries) is not list or not 1 <= len(entries) <= BATCH_SEGMENTS:
        raise ApiError('提交需要包含当前批次的每个段落。')
    if job_layout(job) >= 3:
        return _submit_reviewed(conn,job,pages,batch_id,entries,row['receipt'])
    answers = {}
    for entry in entries:
        if type(entry) is not dict or not isinstance(entry.get('id'),str) or entry['id'] in answers:
            raise ApiError('段落编号不正确或重复。')
        if entry.get('keep') is True and set(entry) <= {'id','keep','reason','language'}:
            answers[entry['id']] = None
        elif (set(entry) == {'id','text'} and isinstance(entry['text'],str) and
              0 < len(entry['text']) <= 12000 and entry['text'].strip() and '\x00' not in entry['text']):
            answers[entry['id']] = entry['text']
        else:
            raise ApiError('每个段落必须提供译文或明确保留原文。')
    try:
        receipt = hashlib.sha256(encoded(answers).encode('utf-8')).hexdigest()
    except UnicodeEncodeError as error:
        raise ApiError('译文包含无效 Unicode 字符。') from error
    if row['receipt']:
        if row['receipt'] != receipt:
            raise ApiError('这个批次已经提交，重复请求的内容不同。',409)
        return dict(job_info(job,pages), batchId=batch_id, accepted=len(answers))
    if job['state'] != 'active':
        raise ApiError('当前任务尚未开始或已经停止。',409)
    members = {r['id']:json.loads(r['payload']) for r in conn.execute('SELECT id,payload FROM segments WHERE job=? AND batch=?', (job['id'],batch_id))}
    if answers.keys() != members.keys():
        raise ApiError('必须一次提交与批次相同的全部段落编号。')
    from translation_literals import preserves_literals
    for key, value in answers.items():
        if value is not None and not preserves_literals(value, members[key].get('protectedTokens',[])):
            raise ApiError('译文缺少受保护的文字或标识符：' + key)
    conn.executemany('UPDATE segments SET answer=?,kept=? WHERE job=? AND id=?',
                     ((v,int(v is None),job['id'],k) for k,v in answers.items()))
    conn.execute('UPDATE batches SET receipt=? WHERE id=?', (receipt,batch_id))
    conn.execute('UPDATE jobs SET submitted=submitted+?,updated=? WHERE id=?', (len(answers),timestamp(),job['id']))
    return dict(job_info(job_row(conn,job['id']),pages), batchId=batch_id, accepted=len(answers))


def _digest(entries):
    try:
        return hashlib.sha256(encoded(entries).encode('utf-8')).hexdigest()
    except UnicodeEncodeError as error:
        raise ApiError('译文包含无效 Unicode 字符。') from error


def _submit_reviewed(conn, job, pages, batch_id, entries, receipt):
    from translation_quality import check_translation
    supplied = {}
    for e in entries:
        if type(e) is not dict or not isinstance(e.get('id'),str) or e['id'] in supplied:
            raise ApiError('段落编号不正确或重复。')
        if e.get('keep') is True and set(e) <= {'id','keep','reason','language'}:
            if not all(isinstance(e[k],str) and len(e[k]) <= 40 for k in ('reason','language') if k in e):
                raise ApiError('保留原因或语言无效。')
        elif (set(e) != {'id','text'} or not isinstance(e['text'],str) or len(e['text']) > 12000
              or not e['text'].strip()):
            raise ApiError('每个段落需要译文 text 或保留原因。')
        supplied[e['id']] = e
    digest = _digest(supplied)
    if receipt:
        if digest not in json.loads(receipt):
            raise ApiError('这个批次已经提交，重复请求的内容不同。',409)
        return dict(job_info(job,pages),batchId=batch_id,accepted=len(entries),needsRevision=False)
    if job['state'] != 'active':
        raise ApiError('当前任务尚未开始或已经停止。',409)
    rows = conn.execute('SELECT id,payload,answer,kept FROM segments WHERE job=? AND batch=? ORDER BY ordinal',
                        (job['id'],batch_id)).fetchall()
    pending = {r['id'] for r in rows if r['answer'] is None and not r['kept']}
    members = {r['id'] for r in rows}
    if not pending <= supplied.keys() <= members:
        raise ApiError('请用 next 读取本批次并提交全部待处理段落编号。')
    problems, good = [], {}
    for r in rows:
        key, payload = r['id'], json.loads(r['payload'])
        if key not in pending:
            previous = ({'id':key,'text':r['answer']} if not r['kept'] else
                        dict(id=key,keep=True,**payload['retainedAs']))
            if key in supplied and supplied[key] != previous:
                raise ApiError('已接受的段落与重试内容不同：' + key,409)
            good[key] = previous
            continue
        e = supplied[key]
        problem = check_translation(payload,e,job['source'],job['target'])
        if problem:
            payload['review'] = problem
            problems.append(dict(id=key,page=payload['pageIndex']+1,**problem))
        else:
            good[key] = e
            payload.pop('review',None)
            if e.get('keep'):
                payload['retainedAs'] = {k:e[k] for k in ('reason','language') if k in e}
        conn.execute('UPDATE segments SET payload=?,answer=?,kept=? WHERE job=? AND id=?',
                     (encoded(payload),None if problem else e.get('text'),int(not problem and e.get('keep',False)),job['id'],key))
    count = len(pending)-len(problems)
    conn.execute('UPDATE jobs SET submitted=submitted+?,updated=? WHERE id=?',(count,timestamp(),job['id']))
    if not problems:
        # Reconcile either the final correction alone or the complete corrected batch.
        conn.execute('UPDATE batches SET receipt=? WHERE id=?',(encoded(sorted({digest,_digest(good)})),batch_id))
    return dict(job_info(job_row(conn,job['id']),pages),batchId=batch_id,accepted=count,
                needsRevision=bool(problems),issues=problems,
                nextAction='next')


def release_job(conn, job_id, state, error=None):
    conn.execute('UPDATE jobs SET state=?,owner=NULL,owner_pid=NULL,owner_host=NULL,heartbeat=NULL,error=?,updated=? WHERE id=?',
                 (state,error,timestamp(),job_id))


def page_results(conn, job, offset):
    if type(offset) is not int or offset < 0:
        raise ApiError('结果页偏移无效。')
    rows = conn.execute('SELECT detail FROM page_results WHERE job=? AND page>=? ORDER BY page LIMIT 33', (job['id'],offset)).fetchall()
    details = [json.loads(r[0]) for r in rows[:32]]
    return {'pageResults':details, 'nextOffset':details[-1]['pageIndex']+1 if len(rows)>32 else None}


def supplement_page(conn, job, pages, page, offset):
    if type(page) is not int or not 1 <= page <= pages or type(offset) is not int or offset < 0:
        raise ApiError('请选择有效的实体页码与补充译文偏移。')
    row = conn.execute('SELECT detail FROM page_results WHERE job=? AND page=?',(job['id'],page-1)).fetchone()
    detail = json.loads(row[0]) if row else {}
    skips = detail.get('skipped',[]) if detail.get('supplementSegments') else []
    entries = []
    for item in skips[offset:offset+4]:
        segment = conn.execute('SELECT answer,payload FROM segments WHERE job=? AND id=?',
                               (job['id'],item['id'])).fetchone()
        if segment and segment['answer']:
            payload = json.loads(segment['payload'])
            entries.append(dict(item,source=payload['text'],text=segment['answer'],rect=payload.get('rect')))
    return {'page':page, 'entries':entries,'nextOffset':offset+4 if len(skips)>offset+4 else None}


def batch_status(conn, job, batch_id=None):
    open_batch = conn.execute('SELECT id FROM batches WHERE job=? AND receipt IS NULL', (job['id'],)).fetchone()
    accepted = conn.execute('SELECT id FROM batches WHERE job=? AND receipt IS NOT NULL ORDER BY rowid DESC LIMIT 1',
                            (job['id'],)).fetchone()
    result = {'outstandingBatchId':open_batch[0] if open_batch else None,
              'lastAcceptedBatchId':accepted[0] if accepted else None}
    if open_batch and job_layout(job) >= 3:
        result['remainingInBatch'] = conn.execute(
            'SELECT count(*) FROM segments WHERE job=? AND batch=? AND answer IS NULL AND kept=0',
            (job['id'],open_batch[0])).fetchone()[0]
    if batch_id is not None:
        row = conn.execute('SELECT receipt FROM batches WHERE job=? AND id=?',(job['id'],check_id(batch_id))).fetchone()
        result['receipt'] = {'batchId':batch_id,'accepted':bool(row and row[0]),'known':row is not None}
    return result


def ensure_owner(conn, job_id, owner, states):
    job = job_row(conn,job_id)
    if job['owner'] != owner or job['state'] not in states:
        raise InterruptedError('翻译任务已暂停。')
    return job


def keepalive(conn, job_id):
    conn.execute('UPDATE jobs SET heartbeat=? WHERE id=?', (time.time(),job_id))
