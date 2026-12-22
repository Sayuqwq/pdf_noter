"""Reader-facing interface. Network work survives the tab that requested it."""

from contextlib import nullcontext
from pathlib import Path
import json
import os
import re
import shutil
import sys
import tempfile
import time
import uuid

from note_sync_git import Remote, Repository, SyncError, base_url, note_path, oid
from note_sync_store import Store, atomic_json, encode, freeze
from sidecar import locked


def new_id():
    return uuid.uuid4().hex


def public_job(row):
    result = json.loads(row["result"])
    return {
        **result,
        "id": row["id"],
        "action": row["action"],
        "state": row["state"],
        "error": row["error"],
        "attempt": row["attempt"],
    }


def public_conflict(saved):
    if not saved:
        return None
    record = json.loads(saved)
    return dict(
        id=record["id"],
        remote=record["remote"],
        items=[dict(item, decision=record["decisions"].get(item["signature"])) for item in record["items"]],
    )


class NoteSyncClient:
    def __init__(self, data_dir, *, worker_command=None, device_id=None):
        self.store = Store(data_dir, device_id)
        self.worker_command = worker_command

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
            c = json.loads(db.execute("SELECT value FROM config WHERE id=1").fetchone()[0])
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
                    or any(ord(x) < 32 or x in "<>" for x in name)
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
                           AND (automatic=0 OR ?=1) AND (action='download' OR ctx IN (SELECT ctx FROM bindings WHERE enabled=1))""",
                    (int(c["autoSync"]),),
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
            c = json.loads(db.execute("SELECT value FROM config WHERE id=1").fetchone()[0])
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
        row = self._row(doc_id)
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
        token = bool(url and self.store.token(url))
        return dict(
            enabled=bool(row["enabled"]),
            url=row["url"],
            effectiveUrl=url,
            path=row["path"],
            configured=bool(row["enabled"] and url and row["path"] and token),
            hasToken=token,
            verified=bool(row["verified"]),
        )

    def is_locked(self, doc_id):
        r = self._row(doc_id)
        return bool(r and r["conflict"])

    def status(self, doc_id):
        row = self._row(doc_id)
        binding = self._binding(doc_id)
        c = self.store.config()
        result = dict(
            binding=binding,
            experimental=c["experimental"],
            autoSync=c["autoSync"],
            phase="unbound",
            history=[],
            events=[],
            jobs=[],
            conflict=None,
        )
        if not row:
            return result
        jobs = self.store.rows("SELECT * FROM jobs WHERE ctx=? ORDER BY created DESC LIMIT 20", (row["ctx"],))
        events = self.store.rows("SELECT id,data FROM events WHERE ctx=? AND seen=0 ORDER BY id", (row["ctx"],))
        result.update(
            history=json.loads(row["history"]),
            events=[dict(json.loads(e["data"]), id=e["id"]) for e in events],
            jobs=[public_job(j) for j in jobs],
            conflict=public_conflict(row["conflict"]),
            error=row["problem"],
            remote=row["known"],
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
            else "error"
            if row["problem"]
            else "queued"
            if any(j["state"] in ("queued", "running", "retry") for j in jobs)
            else "idle"
        )
        return result

    def _job(self, doc, ctx, action, url, path, source, *, automatic=False, stage=None):
        job_id = new_id()
        # Do not let close return until the snapshot it acknowledges is durable and pinned.
        directory = self.store.root / "outbox" / job_id
        try:
            with (locked(self.store.root / ctx) if stage is not None else nullcontext()):
                if stage is not None:
                    freeze(stage, directory, self.store.data)
                with self.store.connect() as db:
                    db.execute(
                        """INSERT INTO jobs(id,doc,ctx,action,state,remote,path,source,created,automatic)
                           VALUES(?,?,?,?,'queued',?,?,?,?,?)""",
                        (job_id, doc, ctx, action, url, path, str(source), time.time(), int(automatic)),
                    )
                    if stage is not None:
                        # Apply holds the same file lock. Read the base and predecessor in
                        # the job's write transaction so another worker cannot advance either.
                        base = db.execute("SELECT base FROM contexts WHERE ctx=?", (ctx,)).fetchone()["base"]
                        prior = db.execute(
                            """SELECT j.id FROM jobs j JOIN captured_jobs c ON j.id=c.job
                               WHERE j.ctx=? AND c.base IS ? AND j.state IN ('queued','retry','running','paused')
                               ORDER BY j.created DESC LIMIT 1""",
                            (ctx, base),
                        ).fetchone()
                        db.execute("INSERT INTO captured_jobs VALUES(?,?,?)", (job_id, base, prior["id"] if prior else None))
        except BaseException:
            if directory.exists():
                shutil.rmtree(directory)
            raise
        self.wake()
        return {"queued": True, "jobId": job_id}

    def job(self, job_id):
        row = self.store.one("SELECT * FROM jobs WHERE id=?", (job_id,))
        if not row:
            raise SyncError("没有此同步任务。", 404)
        return public_job(row)

    def action(self, doc_id, pdf_path, payload):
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
            return self._apply(row)
        if not cfg["experimental"] or not binding["configured"]:
            raise SyncError("请启用实验性互联并配置有效远端。", 409)
        if method in ("push", "pull") and self.is_locked(doc_id):
            raise SyncError("请先完成此笔记的冲突处理。", 409)
        kind = {"open": "pull", "close": "push"}.get(method, method)
        if kind == "push" and payload.get("dirty"):
            raise SyncError("请先保存本机修改，再推送。", 409)
        if kind in ("fetch", "pull"):
            prior = self.store.one(
                "SELECT id FROM jobs WHERE ctx=? AND action=? AND state IN ('queued','running') ORDER BY created LIMIT 1",
                (row["ctx"], kind),
            )
            if prior:
                return {"queued": True, "jobId": prior["id"]}
        return self._job(
            doc_id,
            row["ctx"],
            kind,
            row["effective"],
            row["path"],
            row["pdf"],
            automatic=automatic,
            stage=pdf_path if kind == "push" else None,
        )

    def _remote(self, url):
        return Remote(url, self.store.token(url))

    def remote_tree(self, payload=None):
        c = self.store.config()
        if not c["experimental"]:
            raise SyncError("请先启用实验性互联。", 409)
        url = base_url((payload or {}).get("url") or c["url"])
        return self._remote(url).request()

    def download(self, payload):
        c = self.store.config()
        url = base_url(payload.get("url") or c["url"])
        path = note_path(payload.get("path"))
        dest = Path(payload.get("destination") or "").resolve()
        if not c["experimental"] or not self.store.token(url):
            raise SyncError("请先启用实验性互联并配置令牌。", 409)
        if (
            dest.suffix.lower() != ".pdf"
            or dest.is_symlink()
            or (dest.exists() and not dest.is_file())
            or not dest.parent.is_dir()
        ):
            raise SyncError("请选择有效的 PDF 文件路径。", 409)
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
                changes = payload.get("changes")
                if not isinstance(changes, dict) or payload.get("from", "local") not in ("local", "remote"):
                    raise SyncError("手动处理内容无效。")
                decision = {"choice": "manual", "from": payload.get("from", "local"), "changes": changes}
            s["decisions"][item["signature"]] = decision
            self.store.execute("UPDATE contexts SET conflict=? WHERE ctx=?", (encode(s), row["ctx"]))
        return {"phase": "conflict", "conflict": public_conflict(encode(s))}

    def finish(self, doc_id, pdf_path, payload=None):
        self.binding(doc_id, pdf_path)
        return self._apply(self._row(doc_id), finish=True)

    def _apply(self, row, finish=False):
        from note_sync_merge import plan_merge, resolve_merge, change_summary
        from note_sync_snapshot import capture, apply, load_tree, snapshot_id, write_tree

        ctx = row["ctx"]
        with locked(self.store.root / ctx), tempfile.TemporaryDirectory(dir=self.store.root / "tmp") as tmp:
            row = self._row(row["doc"])
            if row["ctx"] != ctx:
                raise SyncError("远端绑定已更改。", 409)
            session = json.loads(row["conflict"]) if row["conflict"] else None
            if not finish and session:
                return {"phase": "conflict", "applied": False, "conflict": public_conflict(row["conflict"])}
            if finish and not session:
                raise SyncError("没有待处理冲突。", 409)
            tip = session["remote"] if session else row["pending"]
            if not tip:
                return {"phase": "idle", "applied": False}
            repo = self.repo(ctx)
            tmp = Path(tmp)
            base = session["base"] if session else row["base"]
            base_data = load_tree(repo.materialize(base, tmp / "base")) if base else None
            remote = load_tree(repo.materialize(tip, tmp / "remote"))
            local = capture(row["pdf"], tmp / "live", lineage_root=self.store.data)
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
                    remote = load_tree(repo.materialize(tip, tmp / "newremote"))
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
                self._pin_conflict(repo, tmp / "live", session)
                self.store.execute(
                    "UPDATE contexts SET conflict=?,pending=? WHERE ctx=?", (encode(session), tip, ctx)
                )
                raise SyncError("处理期间版本已变化，已保留仍适用的决定，请复核后完成。", 409)
            if plan["conflicts"] and not finish:
                session = dict(
                    id=new_id(), base=base, remote=tip, digest=local_hash, items=plan["conflicts"], decisions={}
                )
                self._pin_conflict(repo, tmp / "live", session)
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
            paths = [tmp / "live", tmp / "remote"]
            if base:
                paths.append(tmp / "base")
            write_tree(merged, folder, sources=paths)
            if changed:
                if local["pdfSha256"] != merged["pdfSha256"]:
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
                folder.replace(frozen / "tree")
            with self.store.connect() as db:
                if resolution:
                    enabled = json.loads(db.execute("SELECT value FROM config WHERE id=1").fetchone()[0])[
                        "experimental"
                    ]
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
    def _pin_conflict(repo, local_dir, session):
        commit = repo.commit(
            local_dir, [session["base"]] if session["base"] else [], "保留冲突发生前的本机笔记"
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
