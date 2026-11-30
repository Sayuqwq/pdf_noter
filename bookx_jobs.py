"""Bounded Bookx import jobs. Preparing an import never saves PDF sidecars."""
import copy
import json
import os
from pathlib import Path
import re
import threading
import time
import uuid

from pdf_backend import ApiError, RequestCancelled


class BookxJobs:
    def __init__(self, backend):
        self.backend = backend
        self.lock = threading.RLock()
        self.jobs = {}
        self.closed = False

    def _job(self, job_id):
        with self.lock:
            job = self.jobs.get(job_id)
            if job is None:
                raise ApiError("迁移任务已结束或不存在，请重新选择目录。", 404)
            return job

    def _launch(self, job, work):
        if self.closed:
            raise ApiError("服务正在关闭，迁移已取消。", 503)
        thread = threading.Thread(target=work, name="bookx-import", daemon=False)
        job["thread"] = thread
        thread.start()

    def start(self, path):
        if not isinstance(path, str) or not path.strip() or len(path) > 32768:
            raise ApiError("请选择 BookxNote 笔记目录。")
        with self.lock:
            if any(j["thread"].is_alive() or j["status"] == "waiting" for j in self.jobs.values()):
                raise ApiError("已有迁移任务，请先完成或取消。", 409)
            # Only owned result files are removed; source folders are never cleaned.
            for old in list(self.jobs)[:-2]:
                prior = self.jobs.pop(old)
                for entry in prior["entries"]:
                    result = entry.get("result")
                    if result and result.parent == self.backend.root / "tmp":
                        result.unlink(missing_ok=True)
            job_id = uuid.uuid4().hex
            job = {"id": job_id, "status": "scanning", "entries": [], "issues": [],
                   "cancel": threading.Event(), "path": path, "createdAt": time.time()}
            self.jobs[job_id] = job
            self._launch(job, lambda: self._scan(job))
        return self.snapshot(job_id)

    def _scan(self, job):
        try:
            from bookx_import import discover
            found = discover(job["path"], cancelled=job["cancel"].is_set)
            grouped = {}
            for source in found["entries"]:
                value = source.get("pdfPath") or ""
                key = os.path.normcase(os.path.abspath(value)) if value else source["id"]
                if key not in grouped:
                    grouped[key] = {"id": source["id"], "name": source["name"], "pdfPath": value,
                                    "status": "pending", "issues": [], "members": []}
                grouped[key]["members"].append(source)
            with self.lock:
                job["entries"] = list(grouped.values())
                job["issues"] = found.get("issues", [])
            self._run(job)
        except RequestCancelled:
            self._finish(job)
        except Exception as error:
            with self.lock:
                job["issues"].append({"message": str(error) or "无法读取笔记目录。"})
                job["status"] = "cancelled" if job["cancel"].is_set() else "complete"

    def _prepare(self, job, entry):
        from bookx_import import convert
        check = job["cancel"].is_set
        if check():
            raise RequestCancelled()
        source = Path(entry["pdfPath"]) if entry["pdfPath"] else None
        if source is None or not source.is_file():
            with self.lock:
                entry["status"] = "missing"
            return
        with self.lock:
            entry["status"] = "converting"
        # open_document indexes the original PDF; it never uploads/copies it.
        document = self.backend.open_document(str(source))
        conversion_document = dict(document, pages=self.backend.bookx_geometry(document["id"]))
        if check():
            raise RequestCancelled()
        notes, issues, identifiers = [], [], set()
        for member in entry["members"]:
            result = convert(member, conversion_document, self.backend, cancelled=check)
            for note in result["annotations"]:
                if note["id"] not in identifiers:
                    identifiers.add(note["id"])
                    notes.append(note)
            issues.extend(result.get("issues", []))
        validated = self.backend.validate_draft(document["id"], notes)
        if check():
            raise RequestCancelled()
        payload = {"document": document, "annotations": validated["annotations"], "issues": issues}
        result_path = self.backend.new_temp(".bookx.json")
        try:
            result_path.write_text(json.dumps(payload, ensure_ascii=False, allow_nan=False), encoding="utf-8")
            with self.lock:
                if check():
                    raise RequestCancelled()
                entry.update(status="ready", result=result_path, issues=issues,
                             documentId=document["id"], count=len(notes))
        except Exception:
            result_path.unlink(missing_ok=True)
            raise

    def _run(self, job):
        with self.lock:
            job["status"] = "running"
        for entry in job["entries"]:
            if job["cancel"].is_set():
                break
            if entry["status"] != "pending":
                continue
            try:
                self._prepare(job, entry)
            except RequestCancelled:
                break
            except Exception as error:
                with self.lock:
                    entry["status"] = "failed"
                    entry["issues"].append({"message": str(error) or "文档转换失败，未加入部分结果。"})
        self._finish(job)

    def _finish(self, job):
        with self.lock:
            if job["cancel"].is_set():
                for entry in job["entries"]:
                    if entry["status"] in ("pending", "converting", "missing"):
                        entry["status"] = "cancelled"
                job["status"] = "cancelled"
            else:
                job["status"] = "waiting" if any(e["status"] == "missing" for e in job["entries"]) else "complete"

    def snapshot(self, job_id):
        job = self._job(job_id)
        with self.lock:
            return {"id": job["id"], "status": job["status"], "issues": copy.deepcopy(job["issues"]),
                    "entries": [{key: copy.deepcopy(entry[key]) for key in
                                 ("id", "name", "pdfPath", "status", "issues", "documentId", "count") if key in entry}
                                for entry in job["entries"]]}

    def _entry(self, job, entry_id):
        entry = next((e for e in job["entries"] if e["id"] == entry_id), None)
        if entry is None:
            raise ApiError("迁移文档不存在。", 404)
        return entry

    def result(self, job_id, entry_id):
        job = self._job(job_id)
        with self.lock:
            entry = self._entry(job, entry_id)
            if entry["status"] != "ready":
                raise ApiError("这份文档尚未完成转换。", 409)
            return json.loads(entry["result"].read_text(encoding="utf-8"))

    def resolve(self, job_id, entry_id, path):
        job = self._job(job_id)
        if not isinstance(path, str) or not path.strip() or len(path) > 32768:
            raise ApiError("请选择关联的 PDF。")
        with self.lock:
            if job["thread"].is_alive() or job["cancel"].is_set():
                raise ApiError("请等待当前转换结束。", 409)
            entry = self._entry(job, entry_id)
            if entry["status"] != "missing":
                raise ApiError("该文档不需要重新定位。", 409)
            source = Path(path).expanduser().resolve()
            if not source.is_file() or source.suffix.lower() != ".pdf":
                raise ApiError("请选择现存的 PDF 文件。")
            entry.update(pdfPath=str(source), status="pending")
            job["status"] = "running"
            self._launch(job, lambda: self._run(job))
        return self.snapshot(job_id)

    def skip(self, job_id, entry_id):
        job = self._job(job_id)
        with self.lock:
            entry = self._entry(job, entry_id)
            if entry["status"] != "missing":
                raise ApiError("只能跳过缺失的 PDF。", 409)
            entry["status"] = "skipped"
            if not job["thread"].is_alive():
                self._finish(job)
        return self.snapshot(job_id)

    def cancel(self, job_id):
        job = self._job(job_id)
        with self.lock:
            job["cancel"].set()
            self._finish(job)
        return self.snapshot(job_id)

    def close(self):
        with self.lock:
            self.closed = True
            jobs = list(self.jobs.values())
            for job in jobs:
                job["cancel"].set()
        for job in jobs:
            job["thread"].join()
