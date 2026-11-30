"""Bounded, cancellable scheduling for read-only PDF searches."""
import secrets
import threading
import time

from pdf_backend import ApiError, RequestCancelled


class SearchJobs:
    MAX_JOBS = 64
    MAX_RUNNING = 4
    TTL = 600
    MAX_RESULTS = 5000
    BATCH = 200

    def __init__(self, backend):
        self.backend = backend
        self.lock = threading.Lock()
        self.jobs = {}
        self.closed = False

    def _prune(self):
        now = time.monotonic()
        for key, job in list(self.jobs.items()):
            if job['finished'] is not None and not job['thread'].is_alive() and now - job['finished'] > self.TTL:
                del self.jobs[key]
        while len(self.jobs) >= self.MAX_JOBS:
            done = [(j['finished'], key) for key, j in self.jobs.items()
                    if j['finished'] is not None and not j['thread'].is_alive()]
            if not done:
                break
            del self.jobs[min(done)[1]]

    def start(self, document_id, data):
        if (not isinstance(data, dict) or set(data) - {'query', 'startPage', 'endPage','caseSensitive','wholeWord','resumePage','previousResults','includePdf','objectPositions'}
                or any(type(data.get(key,False)) is not bool for key in ('caseSensitive','wholeWord','includePdf'))
                or not isinstance(data.get('query'), str) or not data['query'].strip()
                or len(data['query']) > 256):
            raise ApiError('Invalid search query')
        count = self.backend.search_page_count(document_id)
        start, end = data.get('startPage', 0), data.get('endPage', count - 1)
        if type(start) is not int or type(end) is not int or start < 0 or end < start or end >= count:
            raise ApiError('Invalid search page range')
        first = data.get('resumePage', start)
        positions = data.get('objectPositions', [])
        if not isinstance(positions, list) or len(positions) > self.MAX_RESULTS + 1:
            raise ApiError('Invalid object positions')
        object_hits = {}
        for slot, pos in enumerate(positions):
            if (not isinstance(pos, list) or len(pos) != 2 or type(pos[0]) is not int
                    or not start <= pos[0] <= end or type(pos[1]) not in (int, float)
                    or not -1e12 <= pos[1] <= 1e12):
                raise ApiError('Invalid object search position')
            object_hits.setdefault(pos[0], []).append({'pageIndex': pos[0], 'objectIndex': slot, 'y': pos[1]})
        previous = data.get('previousResults', 0)
        if (type(first) is not int or not start <= first <= end or type(previous) is not int
                or not 0 <= previous < self.MAX_RESULTS or (previous and first == start)):
            raise ApiError('Invalid search checkpoint')
        with self.lock:
            if self.closed:
                raise ApiError('Search service is closed', 503)
            self._prune()
            for job in self.jobs.values():
                if job['documentId'] == document_id and job['status'] == 'running':
                    job['cancel'].set()
                    job['status'] = 'cancelled'
                    job['finished'] = time.monotonic()
            if (len(self.jobs) >= self.MAX_JOBS or
                    sum(j['thread'].is_alive() for j in self.jobs.values()) >= self.MAX_RUNNING):
                raise ApiError('Too many searches; retry shortly', 503)
            job = {'id': secrets.token_hex(16), 'documentId': document_id, 'query': data['query'],
                   'caseSensitive':data.get('caseSensitive',False), 'wholeWord':data.get('wholeWord',False),
                   'startPage': start, 'endPage': end, 'firstPage': first, 'previousResults': previous,
                   'status': 'running', 'scannedPages': first - start,
                   'includePdf': data.get('includePdf', True), 'objectHits': object_hits,
                   'totalPages': end - start + 1, 'results': [], 'cancel': threading.Event(),
                   'finished': None, 'truncated': False}
            thread = threading.Thread(target=self._run, args=(job,), daemon=True, name='pdf-search')
            job['thread'] = thread
            self.jobs[job['id']] = job
            thread.start()
            return self._snapshot(job, 0)

    def _run(self, job):
        options = {'case_sensitive':job['caseSensitive'], 'whole_word':job['wholeWord']} if job['caseSensitive'] or job['wholeWord'] else {}
        try:
            for index in range(job['firstPage'], job['endPage'] + 1):
                if job['cancel'].is_set():
                    break
                results = []
                while job['includePdf']:
                    try:
                        results = self.backend.search_page(job['documentId'], index, job['query'],
                                                           _cancel_check=job['cancel'].is_set, **options)
                        break
                    except ApiError as error:
                        if error.status != 503 or job['cancel'].wait(.05):
                            raise
                objects = job['objectHits'].pop(index, ())
                if objects:
                    results = sorted([*results, *objects], key=lambda hit:
                                     hit['y'] if 'objectIndex' in hit else (hit.get('rects') or [[0, 0]])[0][1])
                with self.lock:
                    if job['cancel'].is_set():
                        break
                    remaining = self.MAX_RESULTS - job['previousResults'] - len(job['results'])
                    job['results'].extend(results[:remaining])
                    job['scannedPages'] += 1
                    if len(results) > remaining or (len(results) == remaining and index < job['endPage']):
                        job['truncated'] = True
                        break
            with self.lock:
                if job['status'] == 'running':
                    job['status'] = 'cancelled' if job['cancel'].is_set() else 'complete'
                    job['finished'] = time.monotonic()
        except RequestCancelled:
            with self.lock:
                job['status'] = 'cancelled'
                job['finished'] = time.monotonic()
        except Exception as error:
            with self.lock:
                if job['status'] == 'running':
                    job['status'] = 'error'
                    job['error'] = str(error) if isinstance(error, ApiError) else 'Search failed'
                    job['finished'] = time.monotonic()

    def _snapshot(self, job, after):
        result = {key: job[key] for key in ('id', 'documentId', 'query', 'startPage', 'endPage',
                                             'status', 'scannedPages', 'totalPages')}
        offset = min(after, len(job['results']))
        result['results'] = job['results'][offset:offset + self.BATCH]
        result['nextOffset'] = offset + len(result['results'])
        result['resultCount'] = len(job['results'])
        result['nextPage'] = job['startPage'] + job['scannedPages']
        if job['truncated']:
            result['truncated'] = True
        if 'error' in job:
            result['error'] = job['error']
        return result

    def snapshot(self, job_id, after=0):
        with self.lock:
            self._prune()
            job = self.jobs.get(job_id)
            if job is None:
                raise ApiError('Search not found', 404)
            return self._snapshot(job, after)

    def cancel(self, job_id):
        with self.lock:
            job = self.jobs.get(job_id)
            if job is None:
                raise ApiError('Search not found', 404)
            if job['status'] == 'running':
                job['cancel'].set()
                job['status'] = 'cancelled'
                job['finished'] = time.monotonic()
            return self._snapshot(job, 0)

    def close(self):
        with self.lock:
            self.closed = True
            jobs = list(self.jobs.values())
            for job in jobs:
                if job['status'] == 'running':
                    job['cancel'].set()
                    job['status'] = 'cancelled'
                    job['finished'] = time.monotonic()
        deadline = time.monotonic() + 2
        for job in jobs:
            job['thread'].join(max(0, deadline - time.monotonic()))
