"""Reader-facing interface. Network work survives the tab that requested it."""

from contextlib import contextmanager, nullcontext
from pathlib import Path
import json
import os
import re
import shutil
import sys
import tempfile
import time
import uuid

from note_sync_git import Remote, RemoteIssue, Repository, SyncError, base_url, note_path, oid
from note_sync_devices import history_numbers
from note_sync_store import Store, atomic_json, encode, freeze, same_pins, require_download_directory
from sidecar import locked


def new_id():
    return uuid.uuid4().hex


def public_job(row, issue=None):
    result = json.loads(row["result"])
    if row["state"] != "running":
        result.pop("progress", None)
    return {
        **result,
        "id": row["id"],
        "action": row["action"],
        "state": row["state"],
        "error": row["error"],
        "attempt": row["attempt"],
        "automatic": bool(row["automatic"]),
        "retryAt": issue["retryAt"] if issue and row["state"] in ("queued","retry","blocked") else
                   round(row["next"] * 1000) if row["state"] == "retry" else 0,
    }


def public_conflict(saved):
    if not saved:
        return None
    record = json.loads(saved)
    return dict(
        id=record["id"],
        base=record["base"],
        remote=record["remote"],
        items=[dict(item, decision=record["decisions"].get(item["signature"])) for item in record["items"]],
    )


class NoteSyncClient:
    def __init__(self, data_dir, *, worker_command=None, device_id=None):
        self.store = Store(data_dir, device_id)
        self.worker_command = worker_command
        self._legacy_main_refs = {}

    def wake(self):
        if self.worker_command is False:
            return
        from note_sync_worker import ensure_worker

        ensure_worker(self.store, self.worker_command)

    def _configured(self, c):
        result = {
            **{k: v for k, v in c.items() if k != "hostMark"},
            "hasToken": bool(c["url"] and self.store.token(c["url"])),
        }
        if self.store.one("SELECT name FROM sqlite_master WHERE type='table' AND name='login_status'"):
            row = self.store.one("SELECT state FROM login_status WHERE id=1")
            if row:
                result["backgroundPermission"] = row["state"]
        return result

    def settings(self, payload=None):
        if payload is None:
            return self._configured(self.store.config())
        with self.store.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            c = self.store.read_config(db)
            old = c.copy()
            for k in ("experimental", "autoSync"):
                if k in payload:
                    if type(payload[k]) is not bool:
                        raise SyncError("设置值应为开关。")
                    c[k] = payload[k]
            if "deviceName" in payload:
                name = payload["deviceName"]
                if (
                    not isinstance(name, str)
                    or not name.strip()
                    or len(name) > 80
                    or any(ord(x) < 32 or ord(x) == 127 or x in "<>" for x in name)
                ):
                    raise SyncError("设备名称无效。")
                c["deviceName"] = name.strip()
            if "url" in payload:
                c["url"] = base_url(payload["url"])
            if "token" in payload:
                if not c["url"]:
                    raise SyncError("请先填写服务地址。")
                self.store.put_token(db, c["url"], payload["token"])
            if old["url"] != c["url"]:
                rows = db.execute("SELECT * FROM bindings WHERE url=''").fetchall()
                for r in rows:
                    self._rebind(db, dict(r), c["url"], r["path"])
            db.execute("UPDATE config SET value=? WHERE id=1", (encode(c),))
            if not c["experimental"]:
                db.execute("UPDATE jobs SET state='paused' WHERE state IN ('queued','retry')")
            elif (
                c["url"] != old["url"]
                or "token" in payload
                or c["experimental"] != old["experimental"]
                or c["autoSync"] != old["autoSync"]
            ):
                db.execute(
                    """UPDATE jobs SET state='queued',next=0,error='' WHERE state IN ('paused','retry')
                           AND (? OR remote=?)
                           AND (automatic=0 OR ?=1) AND (action='download' OR ctx IN (SELECT ctx FROM bindings WHERE enabled=1))""",
                    (c["experimental"]!=old["experimental"] or c["autoSync"]!=old["autoSync"],
                     c["url"], int(c["autoSync"])),
                )
            if not c["autoSync"]:
                db.execute("UPDATE jobs SET state='paused' WHERE automatic=1 AND state IN ('queued','retry')")
        if self.worker_command is not False and (
            old["experimental"] != c["experimental"] or "experimental" in payload
        ):
            from note_sync_worker import autostart

            autostart(self.store, c["experimental"], self.worker_command)
        if c["experimental"]:
            self.wake()
        return self._configured(c)

    def _rebind(self, db, r, url, path):
        old = r["ctx"]
        state = db.execute("SELECT conflict FROM contexts WHERE ctx=?", (old,)).fetchone()
        if state and state[0]:
            raise SyncError("请先解决此笔记的同步冲突，再更改远端。", 409)
        ctx = new_id()
        db.execute("UPDATE jobs SET state='paused' WHERE ctx=? AND state IN ('queued','retry')", (old,))
        db.execute("INSERT INTO contexts(ctx,url,path) VALUES(?,?,?)", (ctx, url, path))
        db.execute("UPDATE bindings SET ctx=? WHERE doc=?", (ctx, r["doc"]))
        return ctx

    def binding(self, doc_id, pdf_path, payload=None):
        pdf = str(Path(pdf_path).resolve())
        with self.store.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            c = self.store.read_config(db)
            row = db.execute("SELECT * FROM bindings WHERE doc=?", (doc_id,)).fetchone()
            if not row:
                # A Git download keeps its binding when the newly created PDF is opened.
                previous = db.execute(
                    "SELECT * FROM jobs WHERE action='download' AND source=? AND state='done' ORDER BY created DESC LIMIT 1",
                    (pdf,),
                ).fetchone()
                if (
                    previous
                    and not db.execute("SELECT 1 FROM bindings WHERE ctx=?", (previous["ctx"],)).fetchone()
                ):
                    ctx = previous["ctx"]
                    url = previous["remote"]
                    path = previous["path"]
                    enabled = 1
                else:
                    ctx, url, path, enabled = new_id(), "", "", 0
                    db.execute("INSERT INTO contexts(ctx,url,path) VALUES(?,?,?)", (ctx, c["url"], ""))
                db.execute("INSERT INTO bindings VALUES(?,?,?,?,?,?)", (doc_id, ctx, pdf, enabled, url, path))
                row = db.execute("SELECT * FROM bindings WHERE doc=?", (doc_id,)).fetchone()
            r = dict(row)
            if pdf != r["pdf"]:
                db.execute("UPDATE bindings SET pdf=? WHERE doc=?", (pdf, doc_id))
            if payload is not None:
                url = base_url(payload.get("url", r["url"]))
                path = payload.get("path", r["path"])
                if path:
                    path = note_path(path)
                effective = url or c["url"]
                enabled = payload.get("enabled", bool(r["enabled"]))
                if type(enabled) is not bool:
                    raise SyncError("远端连接应为开关。")
                if "token" in payload and effective:
                    self.store.put_token(db, effective, payload["token"])
                if effective != (r["url"] or c["url"]) or path != r["path"]:
                    r["ctx"] = self._rebind(db, r, effective, path)
                db.execute(
                    "UPDATE bindings SET url=?,path=?,enabled=? WHERE doc=?", (url, path, int(enabled), doc_id)
                )
                if not enabled:
                    db.execute(
                        "UPDATE jobs SET state='paused' WHERE ctx=? AND state IN ('retry','queued')",
                        (r["ctx"],),
                    )
                elif c["experimental"]:
                    db.execute(
                        """UPDATE jobs SET state='queued',next=0,error='' WHERE ctx=? AND state IN ('paused','retry')
                               AND (automatic=0 OR ?=1)""",
                        (r["ctx"], int(c["autoSync"])),
                    )
        if payload is not None and c["experimental"] and enabled:
            self.wake()
        return self._binding(doc_id)

    def _row(self, doc_id):
        return self.store.one(
            """SELECT b.*,s.url AS effective,s.verified,s.problem,s.base,s.known,s.pending,s.history,s.conflict
                                 FROM bindings b JOIN contexts s ON b.ctx=s.ctx WHERE b.doc=?""",
            (doc_id,),
        )

    def _binding(self, doc_id):
        return self._binding_fields(self._row(doc_id))

    def _binding_fields(self, row, token=None):
        if not row:
            return dict(
                enabled=False,
                url="",
                effectiveUrl="",
                path="",
                configured=False,
                verified=False,
                hasToken=False,
            )
        url = row["effective"]
        if token is None:
            token = url and self.store.token(url)
        return dict(
            enabled=bool(row["enabled"]),
            url=row["url"],
            effectiveUrl=url,
            path=row["path"],
            configured=bool(row["enabled"] and url and row["path"] and token),
            hasToken=bool(token),
            verified=bool(row["verified"]),
        )

    def is_locked(self, doc_id):
        r = self._row(doc_id)
        return bool(r and r["conflict"])

    def _qualify_cached_main(self, row, history):
        # Older workers shortened both main refs to "main" and coalesced them
        # on equal tips. Read the mirror once, never fetch or rewrite the journal.
        ctx = row["ctx"]
        legacy = [c for c in history if "main" in c.get("refs", ())]
        if not legacy:
            self._legacy_main_refs.pop(ctx, None)
            return
        if len(legacy) == 2 and any(c["oid"] == row["known"] for c in legacy):
            # The cached remote tip disambiguates two separate rows. The applied
            # base can differ from the local main ref, so do not substitute it.
            for commit in legacy:
                name = "refs/remotes/peer/main" if commit["oid"] == row["known"] else "refs/heads/main"
                commit["refs"] = [name if r == "main" else r for r in commit["refs"]]
            return
        key = (row["known"], tuple(c["oid"] for c in legacy))
        prior, tips = self._legacy_main_refs.get(ctx, (None, {}))
        if prior != key:
            tips = {}
            if (self.store.root / "mirrors" / ctx / "HEAD").is_file():
                try:
                    tips = self.repo(ctx).branch_tips()
                except (OSError, SyncError):
                    pass  # Still show the last known remote tip if the mirror is unavailable.
            self._legacy_main_refs[ctx] = (key, tips)
        for commit in legacy:
            tip = commit["oid"]
            names = [r for r in tips.get(tip, ()) if r in ("refs/heads/main", "refs/remotes/peer/main")]
            if not names and row["known"] == tip:
                names = ["refs/remotes/peer/main"]
            if names:
                commit["refs"] = [r for r in commit["refs"] if r != "main"] + names

    def status(self, doc_id):
        row = self._row(doc_id)
        # Use one binding and one credential read for both the status and its roster.
        token = self.store.token(row["effective"]) if row and row["effective"] else ""
        binding = self._binding_fields(row, token)
        c = self.store.config()
        result = dict(
            binding=binding,
            experimental=c["experimental"],
            autoSync=c["autoSync"],
            phase="unbound",
            history=[],
            historyNumbers=[],
            events=[],
            jobs=[],
            conflict=None,
        )
        if not row:
            return result
        jobs = self.store.rows("SELECT * FROM jobs WHERE ctx=? ORDER BY created DESC,rowid DESC LIMIT 20", (row["ctx"],))
        waiting = self.store.one("""SELECT count(*) AS total, count(CASE WHEN action='push' THEN 1 END) AS pushes
                                FROM jobs WHERE ctx=? AND state IN ('queued','retry','running','blocked')""",(row["ctx"],))
        issue = None
        if binding["configured"] and c["experimental"]:
            issue = self.store.local_issues(row["ctx"]).get(row["ctx"]) or self.store.remote_issues(row["effective"]).get(row["effective"])
        events = self.store.rows("SELECT id,data FROM events WHERE ctx=? AND seen=0 ORDER BY id", (row["ctx"],))
        history = json.loads(row["history"])
        self._qualify_cached_main(row, history)
        numbers = history_numbers(self.store, row["effective"], token, history)
        result.update(
            history=history,
            historyNumbers=numbers,
            events=[dict(json.loads(e["data"]), id=e["id"]) for e in events],
            jobs=[public_job(j,issue) for j in jobs],
            connectionIssue=issue,
            waiting=waiting["total"],
            pendingPushes=waiting["pushes"],
            conflict=public_conflict(row["conflict"]),
            error=row["problem"],
            remote=row["known"],
            pending=row["pending"],
        )
        result["phase"] = (
            "conflict"
            if row["conflict"]
            else "disabled"
            if not c["experimental"]
            else "unbound"
            if not binding["configured"]
            else "pendingApply"
            if row["pending"]
            else "offline"
            if issue
            else "error"
            if row["problem"]
            else "queued"
            if waiting["total"]
            else "idle"
        )
        return result

    def _job(self, doc, ctx, action, url, path, source, *, automatic=False, stage=None, tab=None):
        job_id = new_id()
        # Do not let close return until the snapshot it acknowledges is durable and pinned.
        directory = self.store.root / "outbox" / job_id
        duplicate = None
        try:
            with (locked(self.store.root / ctx) if stage is not None else nullcontext()):
                if stage is not None:
                    freeze(stage, directory, self.store.data)
                with self.store.connect() as db:
                    db.execute("BEGIN IMMEDIATE")
                    if stage is not None and automatic:
                        last = db.execute(
                            """SELECT j.id,j.state,c.base IS s.base AS matching FROM jobs j
                               JOIN captured_jobs c ON j.id=c.job JOIN contexts s ON s.ctx=j.ctx
                               JOIN remote_failures f ON f.remote=j.remote WHERE j.ctx=? AND j.remote=?
                               ORDER BY j.created DESC,j.rowid DESC LIMIT 1""",(ctx,url)
                        ).fetchone()
                        if (last and last["matching"] and last["state"] in ("retry","queued")
                                and same_pins(directory, directory.parent/last["id"])):
                            duplicate = last["id"]
                    if not duplicate:
                        db.execute(
                            """INSERT INTO jobs(id,doc,ctx,action,state,remote,path,source,created,automatic)
                               VALUES(?,?,?,?,'queued',?,?,?,?,?)""",
                            (job_id, doc, ctx, action, url, path, str(source), time.time(), int(automatic)),
                        )
                        if type(tab) is int and 1 <= tab <= 100000:
                            db.execute("INSERT INTO job_tabs VALUES(?,?)",(job_id,tab))
                        if stage is not None:
                            # Apply holds the same file lock. Read the base and predecessor in
                            # the job's write transaction so another worker cannot advance either.
                            base = db.execute("SELECT base FROM contexts WHERE ctx=?", (ctx,)).fetchone()["base"]
                            prior = db.execute(
                                """SELECT j.id FROM jobs j JOIN captured_jobs c ON j.id=c.job
                               WHERE j.ctx=? AND c.base IS ? AND j.state IN ('queued','retry','running','paused','blocked')
                                   ORDER BY j.created DESC,j.rowid DESC LIMIT 1""",
                                (ctx, base),
                            ).fetchone()
                            db.execute("INSERT INTO captured_jobs VALUES(?,?,?)", (job_id, base, prior["id"] if prior else None))
        except BaseException:
            if directory.exists():
                shutil.rmtree(directory)
            raise
        if duplicate:
            shutil.rmtree(directory, ignore_errors=True)
        self.wake()
        return {"queued": True, "jobId": duplicate or job_id}

    def job(self, job_id):
        row = self.store.one("SELECT * FROM jobs WHERE id=?", (job_id,))
        if not row:
            raise SyncError("没有此同步任务。", 404)
        issue = self.store.local_issues(row["ctx"]).get(row["ctx"]) or self.store.remote_issues(row["remote"]).get(row["remote"])
        return dict(public_job(row,issue), connectionIssue=issue)

    def transfers(self, *, names=False):
        """Small live view for all tabs, including jobs surviving a closed tab."""
        rows = self.store.rows(
            """SELECT id,doc,action,state,result,automatic,next,remote,source,t.slot,j.ctx
               FROM jobs j LEFT JOIN job_tabs t ON t.job=j.id
               WHERE state IN ('running','queued','retry') OR
               (state='blocked' AND (action='download' OR EXISTS(SELECT 1 FROM bindings b WHERE b.ctx=j.ctx AND b.enabled=1)))
               ORDER BY CASE state WHEN 'running' THEN 0 WHEN 'queued' THEN 1 ELSE 2 END,created"""
        )
        issues = self.store.remote_issues()
        local = self.store.local_issues()
        return {"jobs": [
            dict(id=row["id"], doc=row["doc"], action=row["action"], state=row["state"],
                 slot=row["slot"],name=Path(row["source"]).name if names else "",
                 automatic=bool(row["automatic"]), connectionIssue=issue,
                 retryAt=issue["retryAt"] if issue else round(row["next"] * 1000),
                 progress=json.loads(row["result"]).get("progress") if row["state"] == "running" else None)
            for row in rows for issue in [local.get(row["ctx"]) or issues.get(row["remote"])]
        ]}

    def action(self, doc_id, pdf_path, payload, *, before_pdf_change=None):
        method = payload.get("action")
        if method not in ("fetch", "push", "pull", "open", "close", "apply", "ack"):
            raise SyncError("未知同步命令。")
        binding = self.binding(doc_id, pdf_path)
        row = self._row(doc_id)
        if method == "ack":
            self.store.execute(
                "UPDATE events SET seen=1 WHERE id=? AND ctx=?", (payload.get("eventId"), row["ctx"])
            )
            return {"acknowledged": True}
        automatic = method in ("open", "close")
        cfg = self.store.config()
        if automatic and (
            not binding["configured"]
            or not cfg["experimental"]
            or not cfg["autoSync"]
            or self.is_locked(doc_id)
        ):
            return {"queued": False}
        if method == "apply":
            if not cfg["experimental"] or not binding["configured"]:
                return {"applied": False, "phase": self.status(doc_id)["phase"]}
            return self._apply(row, before_pdf_change=before_pdf_change)
        if not cfg["experimental"] or not binding["configured"]:
            raise SyncError("请启用实验性互联并配置有效远端。", 409)
        if method in ("push", "pull") and self.is_locked(doc_id):
            raise SyncError("请先完成此笔记的冲突处理。", 409)
        kind = {"open": "pull", "close": "push"}.get(method, method)
        if kind == "push" and payload.get("dirty"):
            raise SyncError("请先保存本机修改，再推送。", 409)
        if kind in ("fetch", "pull"):
            prior = self.store.one(
                "SELECT id FROM jobs WHERE ctx=? AND action=? AND state IN ('queued','running','retry','blocked') ORDER BY created LIMIT 1",
                (row["ctx"], kind),
            )
            if prior:
                self.wake()
                return {"queued": True, "jobId": prior["id"]}
        return self._job(
            doc_id,
            row["ctx"],
            kind,
            row["effective"],
            row["path"],
            row["pdf"],
            automatic=automatic,
            tab=payload.get("tab"),
            stage=pdf_path if kind == "push" else None,
        )

    def _remote(self, url):
        return Remote(url, self.store.token(url))

    @contextmanager
    def connection(self, url):
        """Record only remote failures. A successful explicit check can wake the waiting queue."""
        remote = self._remote(url)
        started = time.time()
        try:
            yield remote
        except RemoteIssue as issue:
            with self.store.connect() as db:
                db.execute("BEGIN IMMEDIATE")
                if self.store.token(url) == remote.token:
                    self.store.failed_remote(db, url, issue)
            raise
        else:
            if self.store.execute("DELETE FROM remote_failures WHERE remote=? AND reported<=?", (url,started)):
                self.wake()

    def reconnect(self, body):
        """Wake the existing queue without duplicating a write or changing its binding."""
        cfg = self.store.config()
        if not cfg["experimental"]:
            raise SyncError("请先启用互联。",409)
        if set(body) in ({"jobId"},{"jobId","destination"}) and isinstance(body["jobId"],str):
            row = self.store.one("SELECT remote,ctx FROM jobs WHERE id=? AND state IN ('queued','retry','running','blocked')",
                                 (body["jobId"],))
            if not row:
                return {"queued":False}
            url = row["remote"]
        elif set(body)=={"documentId"} and isinstance(body["documentId"],str):
            row = self._row(body["documentId"])
            if not row or not row["enabled"]:
                raise SyncError("当前笔记未启用互联。",409)
            url = row["effective"]
        elif body == {"online":True}:
            count = self.store.execute("UPDATE remote_failures SET retry_at=0 WHERE kind='offline' AND retry_at>0")
            if count:
                self.wake()
            return {"queued":bool(count)}
        else:
            raise SyncError("需要指定待重连的任务或笔记。")
        blocked = self.store.one("SELECT * FROM jobs WHERE ctx=? AND state='blocked' ORDER BY created,rowid LIMIT 1",
                                 (row["ctx"],))
        if blocked:
            dest = Path(blocked["source"])
            if "destination" in body:
                if blocked["action"]!="download" or body["jobId"]!=blocked["id"]:
                    raise SyncError("只能重新选择当前下载任务的保存位置。",409)
                new = self._download_target(body["destination"])
                if dest!=new:
                    from note_sync_apply import _stage, _legacy_stage
                    if (dest.exists() or _stage(dest,lineage_root=self.store.data).exists()
                            or _legacy_stage(dest).exists()):
                        raise SyncError("原目录已有文件或未完成的事务，请先恢复原目录权限。",409)
                dest=new
            if blocked["action"]=="download":
                self._download_target(str(dest))
            elif not self.store.one("SELECT enabled FROM bindings WHERE ctx=? AND enabled=1",(blocked["ctx"],)):
                raise SyncError("当前笔记未启用互联。",409)
            if blocked["automatic"] and not cfg["autoSync"]:
                raise SyncError("请先启用自动同步。",409)
            updated=self.store.execute("""UPDATE jobs SET source=?,state='queued',next=0,error='',result='{}'
                                          WHERE id=? AND state='blocked'""",(str(dest),blocked["id"]))
            if updated:
                self.wake()
            return {"queued":bool(updated)}
        if "destination" in body:
            raise SyncError("下载任务状态已变化，请刷新后重试。",409)
        if self.store.one("SELECT 1 FROM jobs WHERE remote=? AND state IN ('queued','retry','running')", (url,)):
            self.store.execute("UPDATE remote_failures SET retry_at=0 WHERE remote=?", (url,))
            self.wake()
            return {"queued":True}
        from note_sync_devices import register
        with self.connection(url) as remote:
            if not register(self.store,remote):
                remote.request()
        return {"queued":False}

    def remote_tree(self, payload=None):
        from note_sync_devices import register

        c = self.store.config()
        if not c["experimental"]:
            raise SyncError("请先启用实验性互联。", 409)
        url = base_url((payload or {}).get("url") or c["url"])
        with self.connection(url) as remote:
            register(self.store, remote)
            return remote.request()

    @staticmethod
    def _download_target(value):
        if not isinstance(value,str):
            raise SyncError("请选择有效的 PDF 文件路径。",409)
        candidate = Path(value)
        if not candidate.is_absolute() or candidate.is_symlink():
            raise SyncError("请选择有效的 PDF 文件路径。",409)
        dest = candidate.resolve()
        if (
            dest.suffix.lower() != ".pdf"
            or dest.is_symlink()
            or (dest.exists() and not dest.is_file())
            or not dest.parent.is_dir()
        ):
            raise SyncError("请选择有效的 PDF 文件路径。", 409)
        try:
            require_download_directory(dest)
        except PermissionError as exc:
            raise SyncError("没有权限保存到该目录，请重新选择可写的文件夹。",403) from exc
        return dest

    def download(self, payload):
        c = self.store.config()
        url = base_url(payload.get("url") or c["url"])
        path = note_path(payload.get("path"))
        if not c["experimental"] or not self.store.token(url):
            raise SyncError("请先启用实验性互联并配置令牌。", 409)
        dest=self._download_target(payload.get("destination"))
        held=self.store.one("""SELECT id FROM jobs WHERE action='download' AND remote=? AND path=?
                              AND state='blocked' ORDER BY created DESC LIMIT 1""", (url,path))
        if held:
            self.reconnect({"jobId":held["id"],"destination":str(dest)})
            return {"queued":True,"jobId":held["id"]}
        prior = self.store.one("""SELECT id FROM jobs WHERE action='download' AND remote=? AND path=?
                                AND source=? AND state IN ('queued','running','retry') LIMIT 1""",
                               (url,path,str(dest)))
        if prior:
            self.wake()
            return {"queued":True,"jobId":prior["id"]}
        ctx = new_id()
        self.store.execute("INSERT INTO contexts(ctx,url,path) VALUES(?,?,?)", (ctx, url, path))
        return self._job("", ctx, "download", url, path, dest)

    def repo(self, ctx):
        c = self.store.config()
        return Repository(self.store.root / "mirrors" / ctx, c["deviceName"], c["deviceId"])

    def adopt_download(self, doc_id, pdf_path, job_id):
        """Attach a completed download to an explicitly opened existing tab without rewriting its data."""
        pdf = str(Path(pdf_path).resolve())
        self.binding(doc_id, pdf)
        with self.store.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            job = db.execute(
                "SELECT * FROM jobs WHERE id=? AND action='download' AND state='done' AND source=?",
                (job_id, pdf),
            ).fetchone()
            if not job:
                raise SyncError("下载意图与当前笔记不一致。", 409)
            row = db.execute(
                "SELECT b.*,s.conflict,s.url AS effective FROM bindings b JOIN contexts s ON s.ctx=b.ctx WHERE doc=?",
                (doc_id,),
            ).fetchone()
            if row["ctx"] != job["ctx"]:
                if (
                    row["conflict"]
                    or row["enabled"]
                    and row["path"]
                    and (row["path"], row["effective"]) != (job["path"], job["remote"])
                ):
                    raise SyncError("当前笔记已有其他远端或冲突。", 409)
                if row["enabled"] and row["path"]:
                    # Keep the established common ancestor and decisions for this binding.
                    return self._binding(doc_id)
                other = db.execute("SELECT 1 FROM bindings WHERE ctx=?", (job["ctx"],)).fetchone()
                if other:
                    raise SyncError("下载意图已由其他笔记使用。", 409)
                db.execute(
                    "UPDATE bindings SET ctx=?,enabled=1,url=?,path=? WHERE doc=?",
                    (job["ctx"], job["remote"], job["path"], doc_id),
                )
                db.execute(
                    "UPDATE jobs SET state='paused' WHERE ctx=? AND state IN ('queued','retry')", (row["ctx"],)
                )
        return self._binding(doc_id)

    def decide(self, doc_id, payload):
        row = self._row(doc_id)
        if not row or not row["conflict"]:
            raise SyncError("没有待处理冲突。", 409)
        with locked(self.store.root / row["ctx"]):
            row = self._row(doc_id)
            if not row["conflict"]:
                raise SyncError("冲突会话已变化。", 409)
            s = json.loads(row["conflict"])
            if payload.get("id", s["id"]) != s["id"]:
                raise SyncError("冲突会话已变化。", 409)
            item = next((i for i in s["items"] if i["signature"] == payload.get("signature")), None)
            if not item or payload.get("choice") not in item["choices"]:
                raise SyncError("此冲突不支持该决定。")
            decision = payload["choice"]
            if decision == "manual":
                from pdf_backend import timestamp
                changes = payload.get("changes")
                if (not isinstance(changes, dict) or not changes or set(changes)-set(item["editable"])
                        or payload.get("from", "local") not in ("local", "remote")):
                    raise SyncError("手动处理内容无效。")
                if "position" in changes:
                    pos=changes["position"]
                    if (not isinstance(pos,dict) or set(pos)!={"x","y"} or
                        any(type(v) not in (float,int) or not -1000000<=v<=1000000 for v in pos.values())):
                        raise SyncError("手动合并的位置无效。")
                for key,limit in (("description",2000),("commentSource",1000000)):
                    if key in changes and (not isinstance(changes[key],str) or len(changes[key])>limit):
                        raise SyncError("手动合并的文字无效或超出长度限制。")
                decision = {"choice":"manual", "from":payload.get("from","local"), "changes":changes,"at":timestamp()}
            s["decisions"][item["signature"]] = decision
            self.store.execute("UPDATE contexts SET conflict=? WHERE ctx=?", (encode(s), row["ctx"]))
        return {"phase": "conflict", "conflict": public_conflict(encode(s))}

    def finish(self, doc_id, pdf_path, payload=None, *, before_pdf_change=None):
        self.binding(doc_id, pdf_path)
        return self._apply(self._row(doc_id), finish=True, before_pdf_change=before_pdf_change,
                           expected_review=(payload or {}).get("id"))

    def _apply(self, row, finish=False, before_pdf_change=None, expected_review=None):
        from note_sync_merge import plan_merge, resolve_merge, change_summary
        from note_sync_snapshot import capture, apply, snapshot_id, write_tree
        from note_sync_apply import apply_notes_only, _promote

        ctx = row["ctx"]
        with locked(self.store.root / ctx), tempfile.TemporaryDirectory(dir=self.store.scratch) as tmp:
            row = self._row(row["doc"])
            if row["ctx"] != ctx:
                raise SyncError("远端绑定已更改。", 409)
            session = json.loads(row["conflict"]) if row["conflict"] else None
            if not finish and session:
                return {"phase": "conflict", "applied": False, "conflict": public_conflict(row["conflict"])}
            if finish and not session:
                raise SyncError("没有待处理冲突。", 409)
            if finish and expected_review is not None and expected_review!=session["id"]:
                raise SyncError("冲突版本已变化，请重新核对。",409)
            tip = session["remote"] if session else row["pending"]
            if not tip:
                return {"phase": "idle", "applied": False}
            repo = self.repo(ctx)
            tmp = Path(tmp)
            base = session["base"] if session else row["base"]
            remote_dir=tmp / "remote"
            receipt = {}
            local = capture(row["pdf"], tmp / "live", lineage_root=self.store.data, receipt=receipt)
            remote = repo.changed_notes(base, tip, local, tmp / "live") if base and not finish else None
            if remote is not None:
                base_data = local
            else:
                base_data = repo.snapshot(base, tmp / "base") if base else None
                remote = repo.snapshot(tip, remote_dir)
            check_related(local, remote)
            local_hash = snapshot_id(local)
            plan = plan_merge(base_data, local, remote)
            newest = row["known"] or row["pending"]
            intent = session.get("finishing") if session else None
            recovered = bool(intent and intent["digest"] == local_hash and newest in (None, tip))
            if session and not recovered and (local_hash != session["digest"] or newest not in (None, tip)):
                # Preserve decisions only when the underlying conflict signature is unchanged.
                tip = newest or tip
                if tip != session["remote"]:
                    remote_dir=tmp / "newremote"
                    remote = repo.snapshot(tip, remote_dir)
                    check_related(local, remote)
                    plan = plan_merge(base_data, local, remote)
                keep = {
                    i["signature"]: session["decisions"][i["signature"]]
                    for i in plan["conflicts"]
                    if i["signature"] in session["decisions"]
                }
                session = dict(
                    id=new_id(),
                    base=base,
                    remote=tip,
                    digest=local_hash,
                    items=plan["conflicts"],
                    decisions=keep,
                )
                if plan["conflicts"]:
                    self._pin_conflict(repo, tmp / "live", session, local)
                    self.store.execute(
                        "UPDATE contexts SET conflict=?,pending=? WHERE ctx=?", (encode(session), tip, ctx)
                    )
                    raise SyncError("处理期间版本已变化，已保留仍适用的决定，请复核后完成。", 409)
                # Both sides may now agree. Never persist a locked, empty conflict list.
            if plan["conflicts"] and not finish:
                session = dict(
                    id=new_id(), base=base, remote=tip, digest=local_hash, items=plan["conflicts"], decisions={}
                )
                self._pin_conflict(repo, tmp / "live", session, local)
                self.store.execute("UPDATE contexts SET conflict=? WHERE ctx=?", (encode(session), ctx))
                return {"phase": "conflict", "applied": False, "conflict": public_conflict(encode(session))}
            if recovered:
                merged = local
                changes = intent["changes"]
            else:
                merged = (
                    resolve_merge(base_data, local, remote, session["decisions"]) if finish else plan["merged"]
                )
                changes = change_summary(local, merged)
            changed = snapshot_id(merged) != local_hash
            if finish and not recovered:
                # A crash between installation and acknowledgement must resume the reviewed result.
                session["finishing"] = dict(
                    digest=snapshot_id(merged), changes=changes, sourceSha=local["pdfSha256"]
                )
                self.store.execute("UPDATE contexts SET conflict=? WHERE ctx=?", (encode(session), ctx))
            folder = tmp / "output"
            paths = [tmp / "live", remote_dir]
            if base:
                paths.append(tmp / "base")
            notes_only = all(local[k] == merged[k] for k in
                ("pdfSha256","geometrySha256","pageCount","ocrLineage","translations"))
            if finish or (changed and not notes_only):
                write_tree(merged, folder, sources=paths, packed=notes_only)
            if changed and notes_only:
                apply_notes_only(row["pdf"], local, merged, paths, receipt, lineage_root=self.store.data)
            elif changed:
                if local["pdfSha256"] != merged["pdfSha256"]:
                    if before_pdf_change:
                        before_pdf_change()
                    if not re.fullmatch(r"[a-zA-Z0-9_-]{1,128}", row["doc"]):
                        raise SyncError("文档身份无效。")
                    receipt = self.store.data / "note-sync-index" / (row["doc"] + ".json")
                    atomic_json(
                        receipt,
                        dict(
                            documentId=row["doc"],
                            path=row["pdf"],
                            previousSha=local["pdfSha256"],
                            expectedSha=merged["pdfSha256"],
                        ),
                    )
                apply(
                    row["pdf"],
                    folder,
                    expected_sha=local["pdfSha256"],
                    expected_snapshot=local_hash,
                    state_dir=self.store.root / "transactions",
                    lineage_root=self.store.data,
                    allow_ocr_fork=finish,
                )
            hist = repo.history()
            source = next((c["device"] for c in hist if c["oid"] == tip), "")
            resolution = None
            if finish:
                resolution = new_id()
                frozen = self.store.root / "outbox" / resolution
                frozen.mkdir()
                _promote(folder,frozen / ("compact" if notes_only else "tree"))
            with self.store.connect() as db:
                db.execute("BEGIN IMMEDIATE")
                if finish or db.execute("SELECT 1 FROM pending_reviews WHERE ctx=?",(ctx,)).fetchone():
                    self.store.finish_review(db,ctx)
                if resolution:
                    enabled = self.store.read_config(db)["experimental"]
                    state = "queued" if enabled and row["enabled"] else "paused"
                    db.execute(
                        """INSERT INTO jobs(id,doc,ctx,action,state,remote,path,source,created)
                               VALUES(?,?,?,'push',?,?,?,?,?)""",
                        (
                            resolution,
                            row["doc"],
                            ctx,
                            state,
                            row["effective"],
                            row["path"],
                            row["pdf"],
                            time.time(),
                        ),
                    )
                    db.execute("INSERT INTO captured_jobs VALUES(?,?,NULL)", (resolution, tip))
                db.execute(
                    """UPDATE contexts SET base=?,pending=CASE WHEN pending=? THEN NULL ELSE pending END,
                             conflict=NULL,problem='' WHERE ctx=?""",
                    (tip, tip, ctx),
                )
                if changed or recovered:
                    event = dict(
                        kind="pulled", oid=tip, device=source, changes=changes, message="远端笔记已合并。"
                    )
                    db.execute(
                        "INSERT OR IGNORE INTO events(ctx,data,dedup) VALUES(?,?,?)",
                        (ctx, encode(event), ctx + ":pull:" + tip),
                    )
            if resolution and state == "queued":
                self.wake()
            previous_sha = session["finishing"]["sourceSha"] if finish else local["pdfSha256"]
            return dict(
                phase=self.status(row["doc"])["phase"],
                applied=changed or recovered,
                changes=changes,
                sha256=merged["pdfSha256"],
                pdfChanged=merged["pdfSha256"] != previous_sha,
            )

    @staticmethod
    def _pin_conflict(repo, local_dir, session, local):
        commit = repo.commit_snapshot(
            local, local_dir, [session["base"]] if session["base"] else [], "保留冲突发生前的本机笔记",
            reference=repo.tree_entries(session["base"]) if session["base"] else None
        )
        repo.run("update-ref", "refs/conflicts/" + session["id"] + "/local", commit)
        repo.run("update-ref", "refs/conflicts/" + session["id"] + "/remote", session["remote"])


def check_related(local, remote):
    if local["pdfSha256"] == remote["pdfSha256"]:
        return
    if local["pageCount"] != remote["pageCount"] or local["geometrySha256"] != remote["geometrySha256"]:
        raise SyncError("原 PDF 哈希或页面几何不匹配。", 409)

    def chain(doc):
        return {doc["pdfSha256"], *(h for edge in doc["ocrLineage"] for h in edge)}

    if not chain(local).intersection(chain(remote)):
        raise SyncError("原 PDF 哈希不匹配，且没有共同 OCR 血缘。", 409)
