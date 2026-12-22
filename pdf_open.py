"""Short-lived, independently cancellable readers for PDF admission and covers."""
import json
import multiprocessing
from pathlib import Path
import tempfile
import threading
import time

from pdf_backend import ApiError, PdfBackend, RequestCancelled


def _worker(pipe, root, request, temp_dir):
    # A native open/load_page can block without returning to Python. Give each
    # open its own process, including its own MuPDF thread and SQLite connection.
    last_stage, last_sent = None, 0

    def progress(stage, current=0, total=0):
        nonlocal last_stage, last_sent
        now = time.monotonic()
        if stage == last_stage and current != total and now - last_sent < .12:
            return
        if stage == last_stage and not total:
            return
        last_stage, last_sent = stage, now
        pipe.send(("progress", dict(stage=stage, current=current, total=total)))

    backend = None
    try:
        progress("reading")
        backend = PdfBackend(root, open_progress=progress)
        backend.temp_dir = Path(temp_dir)
        if "cover" in request:
            data = backend.cover(request["cover"])
        else:
            if "recentId" in request:
                doc = backend.document(request["recentId"])
            else:
                doc = backend.open_document(request["path"], request.get("documentId"),
                                            request.get("checkMoves") is True)
            if "id" in doc and not doc["needsRelink"] and not doc["missing"]:
                if backend.open_outline is None:
                    progress("outline")
                    backend.open_outline = backend.outline(doc["id"])["items"]
                doc["openOutline"] = backend.open_outline
                progress("drafts")
                doc["openDrafts"] = backend.drafts(doc["id"])
            progress("transfer")
            data = json.dumps(doc, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode()
        backend.close()
        pipe.send(("result", None))
        pipe.send_bytes(data)
    except ApiError as error:
        pipe.send(("error", (str(error), error.status)))
    except (BrokenPipeError, EOFError):
        pass
    finally:
        pipe.close()
        if backend:
            backend.close()


class PdfOpens:
    def __init__(self, root, shutdown):
        self.root = root
        self.shutdown = shutdown
        self.lock = threading.Lock()
        self.jobs = {}
        self.readers = threading.BoundedSemaphore(2)
        # Home previews must never occupy a reader slot or the render executor.
        self.covers = threading.BoundedSemaphore(1)

    def status(self, key, cancel=False):
        with self.lock:
            job = self.jobs.get(key)
            if not job:
                return {"stage": "waiting"}
            if cancel:
                job["stop"].set()
            return job["status"]

    def run(self, key, request, disconnected):
        job = {"stop": threading.Event(), "status": {"stage": "waiting"}}
        slots = self.covers if "cover" in request else self.readers
        with self.lock:
            if key in self.jobs:
                raise ApiError("加载任务已存在。", 409)
            self.jobs[key] = job

        def check():
            if self.shutdown.is_set() or disconnected():
                raise RequestCancelled()
            if job["stop"].is_set():
                raise ApiError("已取消打开。", 409)

        try:
            check()
            while not slots.acquire(timeout=.05):
                check()
            try:
                check()
                with self.lock:
                    job["status"] = {"stage": "starting"}
                # Terminating MuPDF may skip child finally blocks. Keep partial
                # sidecar asset extractions owned by the service until reaped.
                with tempfile.TemporaryDirectory(prefix="pdf-open-", dir=self.root / "tmp") as folder:
                    return self._read(request, job, check, folder)
            finally:
                slots.release()
        finally:
            with self.lock:
                self.jobs.pop(key, None)

    def _read(self, request, job, check, folder):
        context = multiprocessing.get_context("spawn")
        receiver, sender = context.Pipe(duplex=False)
        process = context.Process(target=_worker, args=(sender, self.root, request, folder), daemon=True)
        try:
            process.start()
            sender.close()
            while True:
                check()
                if not receiver.poll(.05):
                    continue
                kind, value = receiver.recv()
                if kind == "result":
                    data = receiver.recv_bytes()
                    check()
                    process.join(.2)
                    return data
                if kind == "error":
                    raise ApiError(*value)
                with self.lock:
                    job["status"] = value
        except (EOFError, OSError) as error:
            raise ApiError("PDF 加载进程异常退出，请重试。", 500) from error
        finally:
            sender.close()
            receiver.close()
            if process.pid is not None:
                if process.is_alive():
                    process.kill()
                process.join()
            process.close()
