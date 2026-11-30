"""Live reader coordination for durable whole-book translation tasks."""
from collections import OrderedDict
from contextlib import contextmanager
from dataclasses import dataclass
import hashlib
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import uuid

from translation_export import TranslationExports, launch_transfer
from owned_process import start_owned_helper
from pdf_backend import ApiError, timestamp
from translation_store import (CHUNK_SIZE, OPEN_STATES, TERMINAL_STATES, TranslationSource, batch_status, check_id, create_job,
                               database, job_info, job_row, next_batch, page_results, release_job,
                               submit_batch, supplement_page, variants)
from translation_worker import process_alive, remove_chunks


HOST = hashlib.sha256(socket.gethostname().encode('utf-8')).hexdigest()[:24]


@dataclass
class Worker:
    source: TranslationSource
    job: str
    lease: str
    handle: str
    process: subprocess.Popen
    directory: tempfile.TemporaryDirectory


def owner_alive(row):
    if not row['owner']:
        return False
    if row['owner_host'] == HOST:
        return process_alive(row['owner_pid'])
    return time.time() - (row['heartbeat'] or 0) < 120


class TranslationJobs:
    def __init__(self, backend):
        self.backend = backend
        self.resolve_handle = None  # Set to the owned reader's live session resolver by LocalServer.
        self.lock = threading.RLock()
        self.exports = TranslationExports(self)
        self.imports = {}
        self.running = {}
        self.cleanups = set()
        self.closed_handles = set()
        self.retired_leases = set()
        self.closed = False
        self.cache_lock = threading.Lock()
        self.cache = OrderedDict()
        self.loading = {}
        self.cache_dir = None
        self.layout_lock = threading.RLock()
        self.layout_worker = threading.Lock()
        self.page_layouts = OrderedDict()
        self.refining = None

    def _source(self, document_id, allow_unlinked=False):
        def resolve():
            row = self.backend._row(document_id)
            if not row['source_path'] or not row['fingerprint']:
                if allow_unlinked:
                    return None
                raise ApiError('请先重新定位原 PDF，再创建译本。',409)
            return TranslationSource(self.backend._check_source(row),row['fingerprint'],row['page_count'])
        return self.backend._call(resolve)

    def import_edition(self, document_id, upload, replace_revision=None):
        source = self._source(document_id)
        with tempfile.TemporaryDirectory(prefix='pdfnoter-translation-') as staging:
            folder = Path(staging)
            config = dict(mode='import', source=str(source.path), fingerprint=source.fingerprint, pages=source.pages,
                          upload=str(upload), replaceRevision=check_id(replace_revision) if replace_revision is not None else None)
            with self.lock:
                if self.closed:
                    raise ApiError('阅读器正在关闭。', 503)
                if document_id in self.imports or len(self.imports) >= 2:
                    raise ApiError('已有译本正在导入，请稍后再试。', 409)
                process = self.imports[document_id] = launch_transfer(config, folder)
            try:
                if process.wait() or not (folder / 'result.json').is_file():
                    error = folder / 'error.txt'
                    raise ApiError(error.read_text(encoding='utf-8') if error.exists() else '导入中断，请查看译本列表。', 409)
                return json.loads((folder / 'result.json').read_text(encoding='utf-8'))
            finally:
                with self.lock:
                    self.imports.pop(document_id, None)

    def _info(self, conn, row, source):
        result = job_info(row,source.pages)
        if row['state'] in ('active','assembling') and (row['owner'] in self.retired_leases or not owner_alive(row)):
            result['state'] = 'paused'
        return result

    def catalog(self, document_id):
        source = self._source(document_id,allow_unlinked=True)
        if source is None or not source.database.exists():
            return {'variants':[], 'job':None}
        # Report the result of begin after the worker has launched or the lease was released.
        with self.lock, database(source) as conn:
            job = conn.execute('SELECT * FROM jobs ORDER BY state IN ' + OPEN_STATES + ' DESC,rowid DESC LIMIT 1').fetchone()
            return {'variants':variants(conn,source.pages), 'job':self._info(conn,job,source) if job else None}

    def create(self, document_id, source_language, target_language, replace=False):
        source = self._source(document_id)
        with self.lock:
            if self.closed:
                raise ApiError('阅读器正在关闭。',503)
            return create_job(source,source_language,target_language,replace)

    def details(self, document_id, job_id, offset=0, supplement=None):
        source = self._source(document_id)
        with database(source) as conn:
            row = job_row(conn,job_id)
            if supplement is not None:
                return supplement_page(conn,row,source.pages,supplement,offset)
            return dict(self._info(conn,row,source), **page_results(conn,row,offset))

    def _watch_worker(self, document_id, worker):
        try:
            directory = Path(worker.directory.name)
            next_check = time.monotonic() + 8
            while worker.process.poll() is None:
                publishing = (directory / 'verify-publication').exists() and not (directory / 'publication-verified').exists()
                if self.resolve_handle and (publishing or time.monotonic() >= next_check):
                    try:
                        live = self.resolve_handle(worker.handle) == (document_id,worker.source.pages)
                    except (OSError,ApiError):
                        live = False
                    with self.lock:
                        if self.running.get(document_id) is worker and not self.closed:
                            if not live:
                                self.pause(document_id)
                            elif publishing:
                                (directory / 'publication-verified').touch()
                    next_check = time.monotonic() + 8
                try:
                    worker.process.wait(timeout=.15)
                except subprocess.TimeoutExpired:
                    continue
            with self.lock:
                if self.running.get(document_id) is worker:
                    self.running.pop(document_id)
                    self.retired_leases.add(worker.lease)
                    with database(worker.source,write=True) as conn:
                        row = job_row(conn,worker.job)
                        if row['owner'] == worker.lease:
                            release_job(conn,worker.job,'failed','后台翻译进程意外退出。已提交的段落可以继续使用。')
        except (OSError,ApiError):
            pass  # A disconnected volume may be unavailable until explicitly reopened.
        finally:
            worker.directory.cleanup()

    def _start(self, document_id, source, job_id, handle):
        current = self.running.get(document_id)
        lease = uuid.uuid4().hex
        with database(source,write=True) as conn:
            row = job_row(conn,job_id)
            if row['state'] in ('ready','empty','cancelled'):
                return job_info(row,source.pages)
            if current and row['owner'] == current.lease and current.job == job_id and current.process.poll() is None:
                if current.handle != handle:
                    raise ApiError('此翻译任务已绑定另一个阅读标签。',409)
                return job_info(row,source.pages)
            if (row['owner'] and row['owner'] not in self.retired_leases and
                    (not current or row['owner'] != current.lease) and owner_alive(row)):
                raise ApiError('另一个阅读器实例正在翻译这份 PDF。',409)
            other = conn.execute('SELECT 1 FROM jobs WHERE id!=? AND state IN ' + OPEN_STATES,(job_id,)).fetchone()
            if other:
                raise ApiError('此 PDF 已开始另一个翻译任务。',409)
            conn.execute("UPDATE jobs SET state='active',owner=?,owner_pid=?,owner_host=?,heartbeat=?,built=0,error=NULL,updated=? WHERE id=?",
                         (lease,os.getpid(),HOST,time.time(),timestamp(),job_id))
        directory = None
        try:
            directory = tempfile.TemporaryDirectory(prefix='pdfnoter-translation-')
            request = Path(directory.name) / 'request.json'
            request.write_text(json.dumps({'source':str(source.path),'pages':source.pages,'fingerprint':source.fingerprint,
                                           'job':job_id,'owner':lease,'parentPID':os.getpid(),
                                           'verifyWindow':bool(self.resolve_handle)}), encoding='utf-8')
            command = ([sys.executable,'--translation-worker'] if getattr(sys,'frozen',False) else
                       [sys.executable,str(Path(__file__).with_name('translation_worker.py'))])
            flags = 0
            if os.name == 'nt':
                flags = subprocess.CREATE_NO_WINDOW | subprocess.BELOW_NORMAL_PRIORITY_CLASS
            process = start_owned_helper(command + [str(request)], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                         stderr=subprocess.DEVNULL, creationflags=flags)
        except Exception as exc:
            if directory:
                directory.cleanup()
            with database(source,write=True) as conn:
                if job_row(conn,job_id)['owner'] == lease:
                    release_job(conn,job_id,'failed','无法启动翻译进程。')
            raise ApiError('无法启动翻译进程。',503) from exc
        worker = Worker(source,job_id,lease,handle,process,directory)
        self.running[document_id] = worker
        threading.Thread(target=self._watch_worker,args=(document_id,worker),daemon=True).start()
        with database(source) as conn:
            return job_info(job_row(conn,job_id),source.pages)

    def command(self, document_id, args):
        handle, action, identifier = args.get('handle'), args.get('action'), check_id(args.get('jobId'))
        if not isinstance(handle,str) or not handle:
            raise ApiError('缺少有效的阅读标签。',409)
        if action not in ('begin','next','submit','status','finish','cancel','supplement'):
            raise ApiError('未知翻译操作。')
        source = self._source(document_id)
        if action == 'begin' and self.resolve_handle:
            with self.lock:
                previous = self.running.get(document_id)
            if previous and previous.job == identifier and previous.handle != handle:
                # A freshly reopened reader may arrive before the old tab's periodic check.
                # Probe the old handle outside both the job mutex and any SQLite transaction.
                try:
                    old_live = self.resolve_handle(previous.handle) == (document_id,source.pages)
                except ApiError as error:
                    if error.status != 409:
                        raise
                    old_live = False
                if not old_live:
                    with self.lock:
                        if self.running.get(document_id) is previous:
                            self.pause(document_id,previous.handle)
        with self.lock:
            if self.closed or (document_id,handle) in self.closed_handles:
                raise ApiError('原阅读标签已关闭。重新打开后请使用新的标签句柄。',409)
            if action == 'begin':
                return self._start(document_id,source,identifier,handle)
            if action == 'supplement':
                with database(source) as conn:
                    return supplement_page(conn,job_row(conn,identifier),source.pages,args.get('page'),args.get('offset',0))
            if action == 'status':
                with database(source) as conn:
                    row = job_row(conn,identifier)
                    return dict(self._info(conn,row,source), **batch_status(conn,row,args.get('batchId')),
                                **page_results(conn,row,args.get('offset',0)))
            worker = self.running.get(document_id)
            with database(source,write=True) as conn:
                row = job_row(conn,identifier)
                owns = worker and worker.job == identifier and worker.lease == row['owner'] and worker.handle == handle
                if action == 'submit' and (owns or row['state'] in TERMINAL_STATES):
                    return submit_batch(conn,row,source.pages,args.get('batchId'),args.get('entries'))
                if action == 'cancel':
                    if row['state'] in ('ready','empty','cancelled'):
                        return job_info(row,source.pages)
                    if row['owner'] and not owns and owner_alive(row):
                        raise ApiError('这个翻译任务正在其他标签或实例中运行。',409)
                    release_job(conn,identifier,'cancelled')
                elif row['state'] in TERMINAL_STATES and action in ('finish','next'):
                    return dict(job_info(row,source.pages), segments=[], batchId=None, done=True)
                elif not owns:
                    raise ApiError('请先对当前标签和任务调用 begin。',409)
                elif action == 'next':
                    return next_batch(conn,row,source.pages)
                elif action == 'finish':
                    if row['scanned'] != source.pages or row['submitted'] != row['total']:
                        raise ApiError('全书段落尚未全部处理。请继续使用 next 和 submit。',409)
                    if row['state'] == 'active':
                        conn.execute("UPDATE jobs SET state='assembling',updated=? WHERE id=?", (timestamp(),identifier))
                else:
                    raise ApiError('请先开始当前翻译任务。',409)
                result = job_info(job_row(conn,identifier),source.pages)
            if action == 'cancel' and worker and worker.job == identifier:
                self._stop_locked(document_id,worker)
            if action == 'cancel':
                cleanup = threading.Thread(target=self._discard,args=(source,identifier,row['generation']),daemon=True)
                self.cleanups.add(cleanup)
                cleanup.start()
            return result

    def _discard(self, source, identifier, generation):
        try:
            remove_chunks(source,generation)
            with database(source,write=True) as conn:
                if job_row(conn,identifier)['state'] == 'cancelled':
                    conn.execute('DELETE FROM segments WHERE job=?',(identifier,))
        except (ApiError,OSError):
            pass  # Only unpublished staging is involved if a removable drive disconnects.
        finally:
            with self.lock:
                self.cleanups.discard(threading.current_thread())

    def _stop_locked(self, document_id, worker):
        self.retired_leases.add(worker.lease)
        if self.running.get(document_id) is worker:
            self.running.pop(document_id)
        if worker.process.poll() is None:
            try:
                worker.process.terminate()
            except OSError:
                pass

    def pause(self, document_id, handle=None):
        with self.lock:
            if handle:
                self.closed_handles.add((document_id,handle))
            worker = self.running.get(document_id)
            if not worker or (handle and handle != worker.handle):
                return {'paused':False}
            try:
                with database(worker.source,write=True) as conn:
                    row = job_row(conn,worker.job)
                    paused = row['owner'] == worker.lease and row['state'] in ('active','assembling')
                    if paused:
                        release_job(conn,worker.job,'paused')
            finally:
                self._stop_locked(document_id,worker)
            return {'paused':paused}

    def _copy_variant(self, source, revision, path):
        digest = hashlib.sha256()
        size = 0
        with database(source) as conn:
            row = conn.execute('SELECT bytes,sha256 FROM variants WHERE revision=?',(revision,)).fetchone()
            if not row:
                raise ApiError('译本已被替换或不可用，请重新选择。',404)
            if type(row['bytes']) is not int or row['bytes'] <= 0:
                raise ApiError('译本内容校验失败。',409)
        # Bound read transactions regardless of PDF size. The cached original/other variants
        # and job submissions keep working while a large generation is copied to the renderer.
        seq = 0
        with path.open('xb') as output:
            while size < row['bytes']:
                with database(source) as conn:
                    group = conn.execute('SELECT seq,CASE WHEN length(data) BETWEEN 1 AND ? THEN data END AS data '
                                         'FROM pdf_chunks WHERE generation=? AND seq>=? ORDER BY seq LIMIT 4',
                                         (CHUNK_SIZE,revision,seq)).fetchall()
                if not group:
                    raise ApiError('译本内容校验失败，或已由新的译本替换。',409)
                for part in group:
                    if part['seq'] != seq or not isinstance(part['data'],bytes):
                        raise ApiError('译本内容校验失败。',409)
                    digest.update(part['data'])
                    size += output.write(part['data'])
                    seq += 1
        if size != row['bytes'] or digest.hexdigest() != row['sha256']:
            raise ApiError('译本内容校验失败。',409)
        return size

    def _prune_cache(self):
        total = sum(item['size'] for item in self.cache.values())
        for key, item in list(self.cache.items()):
            if len(self.cache) <= 3 and (len(self.cache) <= 1 or total <= 512*1024*1024):
                break
            if item['inUse']:
                continue
            try:
                item['path'].unlink(missing_ok=True)
            except PermissionError:
                continue  # Still open in the native reader's independently bounded LRU.
            total -= item['size']
            del self.cache[key]

    @contextmanager
    def open_variant(self, document_id, revision):
        key = document_id, check_id(revision)
        while True:
            with self.cache_lock:
                if self.closed:
                    raise ApiError('阅读器正在关闭。',503)
                item = self.cache.get(key)
                if item:
                    item['inUse'] += 1
                    self.cache.move_to_end(key)
                    break
                waiting = self.loading.get(key)
                if not waiting:
                    self.loading[key] = threading.Event()
                    if self.cache_dir is None:
                        self.cache_dir = Path(tempfile.mkdtemp(prefix='pdfnoter-translated-view-'))
                    path = self.cache_dir / (revision + '-' + uuid.uuid4().hex + '.pdf')
                    break
            waiting.wait()
        if not item:
            try:
                size = self._copy_variant(self._source(document_id),revision,path)
                with self.cache_lock:
                    if self.closed:
                        raise ApiError('阅读器正在关闭。',503)
                    item = {'path':path,'size':size,'inUse':1}
                    self.cache[key] = item
                    self._prune_cache()
            except Exception:
                path.unlink(missing_ok=True)
                raise
            finally:
                with self.cache_lock:
                    self.loading.pop(key).set()
                if self.closed and not item:
                    self._cleanup_cache()
        try:
            yield item['path']
        finally:
            with self.cache_lock:
                item['inUse'] -= 1
                self._prune_cache()
            if self.closed:
                self._cleanup_cache()

    def prepare_layout(self, document_id, revision, index, wait=False):
        key = (document_id, revision, index)
        with self.layout_lock:
            if key in self.page_layouts:
                self.page_layouts.move_to_end(key)
                return 'ready' if self.page_layouts[key] else 'unchanged'
        if not self.layout_worker.acquire(blocking=wait):
            return 'busy'
        try:
            with self.layout_lock:
                if key in self.page_layouts:
                    return 'ready' if self.page_layouts[key] else 'unchanged'
            source = self._source(document_id)
            if not 0 <= index < source.pages:
                raise ApiError('页码超出范围。', 404)
            with database(source) as conn:
                row = conn.execute('SELECT v.source,v.target,j.result FROM variants v JOIN jobs j ON j.id=v.job '
                                   'WHERE v.revision=?',(check_id(revision),)).fetchone()
            if not row:
                raise ApiError('译本已被替换。', 404)
            summary = json.loads(row['result'] or '{}')
            if summary.get('layoutVersion',1) >= 2 or summary.get('transferOrigin'):
                return 'current'
            with self.open_variant(document_id,revision) as published, tempfile.TemporaryDirectory(prefix='pdfnoter-translation-') as staging:
                folder = Path(staging)
                request = folder / 'request.json'
                request.write_text(json.dumps({'mode':'reflow','source':str(source.path),'published':str(published),
                                               'page':index,'from':row['source'],'to':row['target']}), encoding='utf-8')
                command = ([sys.executable,'--translation-worker'] if getattr(sys,'frozen',False) else
                           [sys.executable,str(Path(__file__).with_name('translation_worker.py'))])
                flags = subprocess.CREATE_NO_WINDOW | subprocess.BELOW_NORMAL_PRIORITY_CLASS if os.name == 'nt' else 0
                with self.layout_lock:
                    if self.closed:
                        raise ApiError('阅读器正在关闭。',503)
                    process = self.refining = start_owned_helper(command+[str(request)],stdin=subprocess.DEVNULL,
                              stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,creationflags=flags)
                try:
                    code = process.wait(timeout=60)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait()
                    code = 1
                finally:
                    with self.layout_lock:
                        self.refining = None
                candidate = folder / 'page.pdf'
                path = None
                with self.layout_lock:
                    if self.closed:
                        return 'unchanged'
                    if not code and candidate.is_file():
                        path = published.parent / ('reflow-' + uuid.uuid4().hex + '.pdf')
                        candidate.replace(path)
                    self.page_layouts[key] = path
                    self._prune_layouts()
                return 'ready' if path else 'unchanged'
        finally:
            self.layout_worker.release()

    def _prune_layouts(self):
        files = [p for p in self.page_layouts.values() if p]
        size = sum(p.stat().st_size for p in files)
        count = len(files)
        for key,path in list(self.page_layouts.items()):
            if path and (count > 8 or size > 64*1024*1024):
                self.backend._call(self.backend._evict_document, (key[0], key[1], path))
                size -= path.stat().st_size
                path.unlink(missing_ok=True)
                count -= 1
            elif path or len(self.page_layouts) <= 256:
                continue
            del self.page_layouts[key]

    @contextmanager
    def open_refined(self, document_id, revision, index):
        key = (document_id, revision, index)
        for _ in range(2):
            with self.layout_lock:
                path = self.page_layouts.get(key)
                if path:
                    self.page_layouts.move_to_end(key)
                    yield path
                    return
            if self.prepare_layout(document_id, revision, index, wait=True) != 'ready':
                break
        raise ApiError('此页的译本排版暂不可用。', 409)

    def variant_path(self, document_id, revision):
        with self.open_variant(document_id,revision) as path:
            return path

    def _cleanup_cache(self):
        with self.cache_lock:
            if not self.cache_dir or self.loading or any(item['inUse'] for item in self.cache.values()):
                return
            directory = self.cache_dir
            self.cache_dir = None
            self.cache.clear()

        def release_native_files():
            for key in list(self.backend.documents):
                if isinstance(key,tuple) and len(key) == 3 and Path(key[2]).parent == directory:
                    self.backend._evict_document(key)

        if not self.backend.closed:
            try:
                self.backend._call(release_native_files)
            except ApiError:
                pass
        shutil.rmtree(directory,ignore_errors=True)

    def close(self):
        with self.lock:
            self.closed = True
            for process in self.imports.values():
                if process.poll() is None:
                    process.kill()
            workers = list(self.running.items())
            cleanups = list(self.cleanups)
            for doc,_ in workers:
                try:
                    self.pause(doc)
                except (OSError,ApiError):
                    pass  # The worker's lease and guard also cover volume disconnect / owner exit.
        with self.layout_lock:
            if self.refining and self.refining.poll() is None:
                self.refining.kill()
        self.exports.close()
        for _,worker in workers:
            try:
                worker.process.wait(timeout=2)
            except subprocess.TimeoutExpired:
                worker.process.kill()
        for cleanup in cleanups:
            cleanup.join(timeout=2)
        self._cleanup_cache()
