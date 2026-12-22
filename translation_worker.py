"""One low-priority, native-PDF-owning process per live translation job."""
import ctypes
import hashlib
import json
import os
from pathlib import Path
import sys
import tempfile
import threading
import time

from pdf_backend import digest_file, timestamp
from translation_store import (CHUNK_SIZE, TranslationSource, database, encoded, ensure_owner,
                               job_row, keepalive, release_job)


def process_alive(pid):
    if type(pid) is not int or pid < 1:
        return False
    if os.name == 'nt':
        kernel = ctypes.WinDLL('kernel32', use_last_error=True)
        kernel.OpenProcess.argtypes = [ctypes.c_ulong,ctypes.c_int,ctypes.c_ulong]
        kernel.OpenProcess.restype = ctypes.c_void_p
        kernel.WaitForSingleObject.argtypes = [ctypes.c_void_p,ctypes.c_ulong]
        kernel.CloseHandle.argtypes = [ctypes.c_void_p]
        handle = kernel.OpenProcess(0x100000,False,pid)
        if not handle:
            return ctypes.get_last_error() == 5  # PROCESS_ACCESS_DENIED
        try:
            return kernel.WaitForSingleObject(handle,0) == 258
        finally:
            kernel.CloseHandle(handle)
    try:
        os.kill(pid,0)
    except ProcessLookupError:
        return False
    except PermissionError:
        pass
    return True


def source_stamp(source):
    stat = source.path.stat()
    return (stat.st_dev,stat.st_ino,stat.st_size,stat.st_mtime_ns)


def verified_stamp(source):
    stamp = source_stamp(source)
    if digest_file(source.path) != source.fingerprint or source_stamp(source) != stamp:
        raise ValueError('原 PDF 内容已经发生变化，翻译已停止。')
    return stamp


def check_stamp(source, stamp):
    if source_stamp(source) != stamp:
        raise ValueError('翻译期间原 PDF 有变化，请重新核对文件。')


from translation_store import job_layout, reclaim_free_pages


def prepare_pages(source, job, owner, stamp):
    import fitz
    from translation_pdf import extract_page, attach_prior_gaps
    previous = (json.loads(job['result']) if job['result'] else {}).get('reviewFromJob')
    layout = job_layout(job)
    with fitz.open(str(source.path)) as document:
        if len(document) != source.pages:
            raise ValueError('原 PDF 页数已经改变。')
        upcoming, previous_tail = None, ''
        if layout >= 3 and job['scanned']:
            with database(source) as conn:
                last = conn.execute('SELECT payload FROM segments WHERE job=? AND page=? AND ordinal>=0 ORDER BY ordinal DESC LIMIT 1',
                                    (job['id'],job['scanned']-1)).fetchone()
                previous_tail = json.loads(last[0])['text'][-180:] if last else ''
        for page in range(job['scanned'],source.pages):
            check_stamp(source,stamp)
            with database(source) as conn:
                ensure_owner(conn,job['id'],owner,('active',))
                prior = conn.execute('SELECT detail FROM page_results WHERE job=? AND page=?',(previous,page)).fetchone() if previous else None
                gaps = json.loads(prior['detail']).get('skipped',[]) if prior else []
                prior_layout = job_layout(job_row(conn,previous)) if gaps else None
            segments = upcoming if upcoming is not None else extract_page(document[page],job['source'],layout)
            if layout >= 3:
                upcoming = extract_page(document[page+1],job['source'],layout) if page+1<source.pages else []
                if segments and previous_tail:
                    segments[0]['before'] = previous_tail
                if segments and upcoming:
                    segments[-1]['after'] = upcoming[0]['text'][:180]
                previous_tail = segments[-1]['text'][-180:] if segments else ''
            if gaps:
                old = segments if layout == prior_layout else extract_page(document[page],job['source'],prior_layout)
                attach_prior_gaps(segments,old,gaps)
            # Persist only bounded, Agent-facing fields, never extraction objects / pixmaps.
            records = []
            for index, segment in enumerate(segments):
                text = segment['text']
                if not isinstance(text,str) or len(text) > 16000:
                    raise ValueError('无法安全分批处理此页的长段落。')
                agent_segment = {k:segment[k] for k in ('id','text','kind','protectedTokens','before','after','priorGaps') if k in segment}
                if segment.get('context') and segment['context'] != text:
                    agent_segment['context'] = segment['context']
                rects = segment.get('rects',[])
                if rects:
                    # One rotated-page box is enough for an Agent to inspect this part of the source.
                    x = min(r[0] for r in rects)
                    y = min(r[1] for r in rects)
                    agent_segment['rect'] = [x,y,max(r[0]+r[2] for r in rects)-x,max(r[1]+r[3] for r in rects)-y]
                agent_segment['pageIndex'] = page
                records.append((job['id'],page,index,segment['id'],encoded(agent_segment)))
            check_stamp(source,stamp)
            with database(source,write=True) as conn:
                ensure_owner(conn,job['id'],owner,('active',))
                from ocr_publish import reuse_answers
                reused = reuse_answers(conn,job['id'],page,records)
                conn.execute('UPDATE jobs SET scanned=?,total=total+?,submitted=submitted+?,updated=?,heartbeat=? WHERE id=?',
                             (page+1,len(records),reused,timestamp(),time.time(),job['id']))


def remove_chunks(source, generation, check_job=None):
    """Reclaim a superseded / interrupted PDF in small transactions. Published data is guarded."""
    while True:
        with database(source,write=True) as conn:
            if check_job:
                ensure_owner(conn,*check_job)
            if conn.execute('SELECT 1 FROM variants WHERE revision=?', (generation,)).fetchone():
                return
            changed = conn.execute('DELETE FROM pdf_chunks WHERE generation=? AND seq IN '
                                   '(SELECT seq FROM pdf_chunks WHERE generation=? LIMIT 8)', (generation,generation))
            if changed.rowcount < 8:
                return


def validate_copy(source, output):
    import fitz
    with fitz.open(str(output)) as copy, fitz.open(str(source.path)) as original:
        if copy.page_count != source.pages or original.page_count != source.pages:
            raise ValueError('译本页数与原 PDF 不符。')
        for index in range(source.pages):
            a, b = original[index], copy[index]
            if a.rotation != b.rotation or a.rect != b.rect or a.cropbox != b.cropbox or a.mediabox != b.mediabox:
                raise ValueError('译本页面尺寸或旋转与原 PDF 不符。')


def assemble(source, job, owner, output, stamp, verify_window):
    from translation_pdf import build_pdf
    identifier = job['id']

    def answers(page):
        with database(source) as conn:
            ensure_owner(conn,identifier,owner,('assembling',))
            return dict(conn.execute('SELECT id,answer FROM segments WHERE job=? AND page=? AND answer IS NOT NULL AND kept=0', (identifier,page)))

    def progress(page):
        check_stamp(source,stamp)
        with database(source,write=True) as conn:
            ensure_owner(conn,identifier,owner,('assembling',))
            conn.execute('UPDATE jobs SET built=?,heartbeat=?,updated=? WHERE id=?',
                         (page+1,time.time(),timestamp(),identifier))

    report = build_pdf(str(source.path),str(output),job['source'],job['target'],answers,progress,
                       write_unchanged=False,layout_version=job_layout(job))
    generation = job['generation']
    guards = (identifier,owner,('assembling',))
    remove_chunks(source,generation,guards)
    detail = report.get('pages',[])
    if len(detail) != source.pages or sorted(p['pageIndex'] for p in detail) != list(range(source.pages)):
        raise ValueError('译本缺少完整的逐页处理结果。')
    if not isinstance(report.get('translatedSegments'),int):
        raise ValueError('译本缺少翻译统计。')
    summary = {k:v for k,v in report.items() if k != 'pages'}
    size = 0
    digest = hashlib.sha256()
    if report['translatedSegments'] or report.get('supplementSegments'):
        validate_copy(source,output)
        with output.open('rb') as stream:
            seq = 0
            while True:
                chunk = stream.read(CHUNK_SIZE)
                if not chunk:
                    break
                with database(source,write=True) as conn:
                    ensure_owner(conn,*guards)
                    conn.execute('INSERT INTO pdf_chunks VALUES(?,?,?)', (generation,seq,chunk))
                    keepalive(conn,identifier)
                size += len(chunk)
                digest.update(chunk)
                seq += 1
    if verified_stamp(source) != stamp:
        raise ValueError('翻译期间原 PDF 已被替换。')
    if verify_window:
        # Finishing may take minutes. Even if an unloading tab lost its pause request,
        # the service must resolve its original live handle again before publication.
        (output.parent / 'verify-publication').touch()
        deadline = time.monotonic() + 45
        while not (output.parent / 'publication-verified').exists():
            if time.monotonic() >= deadline:
                with database(source,write=True) as conn:
                    ensure_owner(conn,*guards)
                    release_job(conn,identifier,'paused')
                raise InterruptedError('等待阅读标签确认超时。')
            time.sleep(.05)
    # Commit exactly one small visible-pointer switch after all PDF bytes are durable.
    old = None
    with database(source,write=True) as conn:
        ensure_owner(conn,*guards)
        check_stamp(source,stamp)
        conn.executemany('INSERT OR REPLACE INTO page_results VALUES(?,?,?)',
                         ((identifier,p['pageIndex'],encoded(p)) for p in detail))
        if size:
            old = conn.execute('SELECT revision FROM variants WHERE source=? AND target=?', (job['source'],job['target'])).fetchone()
            conn.execute('INSERT OR REPLACE INTO variants VALUES(?,?,?,?,?,?,?)',
                         (job['source'],job['target'],generation,identifier,size,digest.hexdigest(),timestamp()))
        release_job(conn,identifier,'ready' if size else 'empty')
        conn.execute('UPDATE jobs SET result=?,built=? WHERE id=?', (encoded(summary),source.pages,identifier))
    if old:
        remove_chunks(source,old['revision'])
    # Receipts remain valid after content has been compacted.
    with database(source,write=True) as conn:
        # A verified translation which could not be drawn remains readable.
        # Keep data page-scoped; status polling must not return the book's text.
        conn.execute('CREATE TEMP TABLE supplement_ids(id TEXT PRIMARY KEY)')
        conn.executemany('INSERT OR IGNORE INTO supplement_ids VALUES(?)',
                         ((item['id'],) for p in detail if p.get('supplementSegments') for item in p['skipped']))
        conn.execute('DELETE FROM segments WHERE job=? AND id NOT IN (SELECT id FROM supplement_ids)',(identifier,))
    reclaim_free_pages(source, minimum=4*1024*1024)


def worker_main(request_file):
    request = Path(request_file).resolve()
    if (request.parent.parent != Path(tempfile.gettempdir()).resolve() or
            not request.parent.name.startswith('pdfnoter-translation-') or request.name != 'request.json'):
        return 2
    config = json.loads(request.read_text(encoding='utf-8'))
    if config.get('mode') in ('export', 'compact', 'import'):
        try:
            if config['mode'] in ('export','compact'):
                from translation_export import build_export
                result = build_export(config, request.parent)
            else:
                from translation_transfer import import_edition
                result = import_edition(config, request.parent)
            if result is not None:
                (request.parent / 'result.json').write_text(encoded(result), encoding='utf-8')
        except Exception as exc:
            (request.parent / 'error.txt').write_text(str(exc), encoding='utf-8')
            return 1
        return 0
    if config.get('mode') == 'reflow':
        import fitz
        from translation_reflow import repair_page
        index = config['page']
        with fitz.open(config['source']) as source_pdf, fitz.open(config['published']) as published:
            blob = repair_page(source_pdf[index], published[index], config['from'], config['to'])
        if blob and len(blob) <= 32 * 1024 * 1024:
            (request.parent / 'page.pdf').write_bytes(blob)
        return 0
    source = TranslationSource(Path(config['source']),config['fingerprint'],config['pages'])
    identifier, owner = config['job'], config['owner']
    finished = threading.Event()

    def watch_parent():
        while not finished.wait(1):
            if not process_alive(config['parentPID']):
                # SQLite rolls back an unfinished transaction. The new reader can reclaim the lease.
                os._exit(0)

    threading.Thread(target=watch_parent,daemon=True).start()
    try:
        if os.name != 'nt':
            os.nice(5)
        stamp = verified_stamp(source)
        with database(source) as conn:
            job = ensure_owner(conn,identifier,owner,('active','assembling'))
        if job['scanned'] < source.pages:
            prepare_pages(source,job,owner,stamp)
        heartbeat = time.monotonic()
        while True:
            with database(source) as conn:
                job = ensure_owner(conn,identifier,owner,('active','assembling'))
            if job['state'] == 'assembling':
                assemble(source,job,owner,request.parent / 'translated.pdf',stamp,config['verifyWindow'])
                return 0
            if time.monotonic() - heartbeat >= 12:
                with database(source,write=True) as conn:
                    ensure_owner(conn,identifier,owner,('active','assembling'))
                    keepalive(conn,identifier)
                heartbeat = time.monotonic()
            time.sleep(.25)
    except InterruptedError:
        return 0
    except Exception as exc:
        try:
            with database(source,write=True) as conn:
                row = job_row(conn,identifier)
                if row['owner'] == owner:
                    release_job(conn,identifier,'failed',str(exc)[:600] or '翻译进程未能完成任务。')
        except Exception:
            pass  # The reader also observes abnormal worker exit and retains existing variants.
        return 1
    finally:
        finished.set()


if __name__ == '__main__':
    sys.exit(worker_main(sys.argv[1]))
