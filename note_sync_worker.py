"""Desktop-independent per-user sync worker. No browser, MuPDF reader, or GUI ownership."""

import argparse
from contextlib import contextmanager
import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time

from note_sync_git import SyncError, resource_url
from note_sync_store import encode


def worker_command(store):
    if getattr(sys, "frozen", False):
        executable = Path(sys.executable).resolve()
        install_root = os.environ.get("PDF_NOTER_INSTALL_ROOT") if os.name == "nt" else None
        if install_root:
            root = Path(install_root).resolve()
            queue = root / ".pdfnoter-updates"
            stable = root / "PDFNoter.exe"
            belongs_to_host = (executable.parent.parent == queue and executable.name.lower() == "pdfnoter.exe"
                               or executable == root / "PDFNoter.legacy.exe")
            if belongs_to_host and (queue / "hosts-installed").is_file() and stable.is_file():
                executable = stable
        args = [str(executable), "--note-sync-worker"]
    else:
        args = [sys.executable, "-E", "-s", str(Path(__file__).resolve())]
    return args + ["--data-dir", str(store.data)]


def ensure_worker(store, command=None):
    # Commands are not exposed through the HTTP interface. The OS lock is authoritative.
    now = time.time()
    with store.connect() as db:
        db.execute("CREATE TABLE IF NOT EXISTS worker(id INTEGER PRIMARY KEY, beat REAL, launching REAL)")
        db.execute("INSERT OR IGNORE INTO worker VALUES(1,0,0)")
        row = db.execute("SELECT beat,launching FROM worker WHERE id=1").fetchone()
        if max(row["beat"], row["launching"]) > now - 12:
            return
        db.execute("UPDATE worker SET launching=? WHERE id=1", (now,))
    args = command or worker_command(store)
    if Path("/.flatpak-info").is_file():
        helper = shutil.which("flatpak-spawn")
        if helper:
            # Without --watch-bus the new Flatpak subprocess survives the reader's exit.
            args = [helper, *args]
    flags = dict(stdin=subprocess.DEVNULL, stderr=subprocess.DEVNULL, stdout=subprocess.DEVNULL, close_fds=True)
    if os.name == "nt":
        flags["creationflags"] = subprocess.CREATE_NO_WINDOW | subprocess.CREATE_NEW_PROCESS_GROUP
    else:
        flags["start_new_session"] = True
    try:
        subprocess.Popen(args, **flags)
    except OSError as exc:
        # Preserve all durable jobs; a future start or manual action will wake them.
        store.execute("UPDATE worker SET launching=0 WHERE id=1")
        raise SyncError("无法启动后台同步进程。", 503) from exc


def autostart(store, enabled, command=None):
    """Register only the explicitly enabled feature in the user's login startup."""
    args = command or worker_command(store)
    test_dir = os.environ.get("PDF_NOTER_SYNC_TEST_STARTUP_DIR")
    if test_dir:
        from note_sync_store import atomic_json

        marker = Path(test_dir) / "PDFNoterSync.json"
        if enabled:
            atomic_json(marker, {"command": args})
        else:
            marker.unlink(missing_ok=True)
        return
    if os.name == "nt":
        import winreg

        with winreg.CreateKey(
            winreg.HKEY_CURRENT_USER, r"Software\Microsoft\Windows\CurrentVersion\Run"
        ) as key:
            if enabled:
                winreg.SetValueEx(key, "PDFNoterNoteSync", 0, winreg.REG_SZ, subprocess.list2cmdline(args))
            else:
                try:
                    winreg.DeleteValue(key, "PDFNoterNoteSync")
                except FileNotFoundError:
                    pass
        return
    if Path("/.flatpak-info").is_file():
        # The portal owns the host login entry and presents the desktop's consent UI.
        import threading

        def register():
            try:
                completed = subprocess.run(
                    ["/app/bin/pdfnoter-sync-background", "on" if enabled else "off", str(store.data)],
                    stdin=subprocess.DEVNULL,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    timeout=130,
                )
                granted = completed.returncode == 0
            except (OSError, subprocess.TimeoutExpired):
                granted = False
            store.execute(
                "INSERT OR REPLACE INTO login_status VALUES(1,?)",
                ("enabled" if enabled and granted else "disabled" if not enabled and granted else "denied",),
            )

        store.execute("CREATE TABLE IF NOT EXISTS login_status(id INTEGER PRIMARY KEY, state TEXT NOT NULL)")
        store.execute("INSERT OR REPLACE INTO login_status VALUES(1,'pending')")
        threading.Thread(target=register, daemon=True, name="pdf-noter-login-portal").start()
        return
    else:
        base = Path(os.environ.get("XDG_CONFIG_HOME") or Path.home() / ".config")
    launch = base / "autostart" / "io.github.Sayuqwq.PDFNoter.Sync.desktop"
    if not enabled:
        launch.unlink(missing_ok=True)
        return
    launch.parent.mkdir(parents=True, exist_ok=True)

    def quote(arg):
        return (
            '"'
            + str(arg)
            .replace("\\", "\\\\\\\\")
            .replace('"', '\\\\"')
            .replace("%", "%%")
            .replace("$", "\\\\$")
            .replace(chr(96), "\\\\" + chr(96))
            + '"'
        )

    tmp = launch.with_suffix(".tmp")
    tmp.write_text(
        "[Desktop Entry]\nType=Application\nName=PDF Noter Sync\nExec="
        + " ".join(map(quote, args))
        + "\nTerminal=false\n",
        encoding="utf-8",
    )
    tmp.replace(launch)


@contextmanager
def exclusive(path):
    stream = path.open("a+b")
    try:
        if os.name == "nt":
            import msvcrt

            if stream.seek(0, 2) == 0:
                stream.write(b"0")
                stream.flush()
            stream.seek(0)
            try:
                msvcrt.locking(stream.fileno(), msvcrt.LK_NBLCK, 1)
            except OSError:
                yield False
                return
        else:
            import fcntl

            try:
                fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                yield False
                return
        yield True
    finally:
        stream.close()


class Paused(Exception):
    pass


class Processor:
    def __init__(self, client):
        self.client = client
        self.store = client.store

    def check(self, j):
        c = self.store.config()
        if not c["experimental"] or j["automatic"] and not c["autoSync"]:
            raise Paused()
        if j["action"] != "download":
            r = self.client._row(j["doc"])
            if not r or not r["enabled"] or r["ctx"] != j["ctx"]:
                raise Paused()
        return self.client._remote(j["remote"])

    def _lookup(self, j, snapshot=None):
        remote = self.check(j)
        try:
            entry = remote.request(j["path"])
        except SyncError as e:
            if e.status != 404:
                raise
            if snapshot is None:
                return remote, None
            entry = self.check(j).request(j["path"], snapshot["pdfSha256"])
        if entry.get("path") != j["path"]:
            raise SyncError("服务端返回的笔记路径不一致。", 422)
        return remote, entry

    def _cache(self, j, repo, head=None):
        self.store.execute(
            "UPDATE contexts SET known=?,history=?,verified=1,problem='' WHERE ctx=?",
            (head, encode(repo.history()), j["ctx"]),
        )

    def _pending(self, j, tip):
        self.store.execute(
            "UPDATE contexts SET pending=? WHERE ctx=? AND (base IS NULL OR base!=?)", (tip, j["ctx"], tip)
        )

    def run(self, j):
        from note_sync_snapshot import capture, load_tree, snapshot_id, write_tree, local_lineage
        from note_sync_merge import plan_merge
        from note_sync_client import check_related
        from pdf_backend import digest_file

        self.check(j)
        repo = self.client.repo(j["ctx"])
        kind = j["action"]
        with tempfile.TemporaryDirectory(dir=self.store.root / "tmp") as tmp:
            tmp = Path(tmp)
            local = None
            if kind == "push":
                pinned = self.store.root / "outbox" / j["id"]
                local_dir = pinned / "tree"
                if local_dir.exists():
                    local = load_tree(local_dir)
                else:
                    local_dir = tmp / "local"
                    local = capture(pinned / "source.pdf", local_dir, lineage_root=pinned)
            remote, entry = self._lookup(j, local)
            if entry is None:
                if kind == "download":
                    raise SyncError("远端没有该笔记路径。", 404)
                self.store.execute("UPDATE contexts SET verified=0,problem='' WHERE ctx=?", (j["ctx"],))
                return {"exists": False}
            url = resource_url(remote.url, entry["gitUrl"])
            head = repo.fetch(url, self.check(j).token)
            self._cache(j, repo, head)
            state = self.store.one("SELECT * FROM contexts WHERE ctx=?", (j["ctx"],))
            if kind == "fetch":
                return {"oid": head}
            if kind == "download":
                return self._download(j, repo, head, tmp)
            if kind == "pull":
                if head:
                    # Ordinary mismatches fail before the UI is ever offered an apply.
                    checksum = digest_file(Path(j["source"]))
                    if checksum != entry["sha256"]:
                        target = load_tree(repo.materialize(head, tmp / "remote"))
                        lineage = local_lineage(self.store.data, j["source"], checksum)
                        hashes = {h for edge in target["ocrLineage"] for h in edge} | {target["pdfSha256"]}
                        if not hashes.intersection({checksum, *(h for edge in lineage for h in edge)}):
                            raise SyncError("原 PDF 哈希不匹配，拉取已停止。", 422)
                    self.check(j)
                    if state["base"] != head:
                        self._pending(j, head)
                return {"oid": head}
            base = state["base"]
            lineage = self.store.one("SELECT * FROM captured_jobs WHERE job=?", (j["id"],))
            if lineage:
                base = lineage["base"]
                if head and lineage["predecessor"]:
                    prior = self.store.one(
                        "SELECT result FROM jobs WHERE id=? AND state='done'", (lineage["predecessor"],)
                    )
                    parent = json.loads(prior["result"]).get("deviceCommit") if prior else None
                    if parent and repo.run("merge-base", "--is-ancestor", parent, head, allowed=(0, 1))[0] == 0:
                        base = parent
            devref = "refs/heads/devices/" + repo.device
            device_head = repo.head("refs/remotes/peer/devices/" + repo.device)
            peer = load_tree(repo.materialize(head, tmp / "remote")) if head else None
            if peer:
                check_related(local, peer)
            elif entry["sha256"] != local["pdfSha256"]:
                raise SyncError("远端路径的原 PDF 身份不一致。", 422)
            pinnedref = "refs/queued/" + j["id"]
            device_commit = repo.head(pinnedref)
            if not device_commit:
                parents = [p for p in (device_head, base) if p]
                if not parents and peer and snapshot_id(peer) == snapshot_id(local):
                    parents = [head]
                device_commit = repo.commit(local_dir, parents, "保存笔记 " + j["path"])
                repo.run("update-ref", pinnedref, device_commit)
            if device_head and device_head != device_commit:
                if repo.run("merge-base", "--is-ancestor", device_head, device_commit, allowed=(0, 1))[0]:
                    # Another installation of the same device advanced its own branch.
                    # Keep both parents, retaining this exact queued snapshot as the new tree.
                    device_commit = repo.commit(
                        local_dir, [device_head, device_commit], "合并设备提交 " + j["path"]
                    )
                    repo.run("update-ref", pinnedref, device_commit)
            if device_head != device_commit:
                repo.push(url, self.check(j).token, device_commit, devref)
            if head is None or head == base or peer and snapshot_id(peer) == snapshot_id(local):
                main = device_commit
                if head and head != main:
                    if snapshot_id(peer) == snapshot_id(local):
                        main = head
                    elif repo.run("merge-base", "--is-ancestor", head, main, allowed=(0, 1))[0]:
                        main = repo.commit(local_dir, [head, device_commit], "合并笔记 " + j["path"])
            else:
                base_data = load_tree(repo.materialize(base, tmp / "base")) if base else None
                result = plan_merge(base_data, local, peer)
                if result["conflicts"]:
                    self._pending(j, head)
                    self._cache(j, repo, head)
                    return {"oid": device_commit, "deviceCommit": device_commit, "needsReview": True}
                merged = result["merged"]
                write_tree(
                    merged,
                    tmp / "merged",
                    sources=[local_dir, tmp / "remote"] + ([tmp / "base"] if base else []),
                )
                main = repo.commit(tmp / "merged", [head, device_commit], "合并笔记 " + j["path"])
            if main != head:
                repo.push(url, self.check(j).token, main, "refs/heads/main")
            same = repo.head(main + "^{tree}") == repo.head(device_commit + "^{tree}")
            # Advance the live base only if this capture still represents its history.
            # Peer-only edits reach the live PDF via apply, including after reopening.
            live_base = state["base"]
            if live_base == base:
                next_base = main if same else device_commit
                pending = None if same else main
            else:
                next_base = live_base
                pending = None if main == live_base else main
            with self.store.connect() as db:
                count = db.execute(
                    """UPDATE contexts SET base=?,pending=?,known=?,verified=1,problem='',history=?
                            WHERE ctx=? AND base IS ? AND conflict IS NULL""",
                    (
                        next_base,
                        pending,
                        main,
                        encode(repo.history()),
                        j["ctx"],
                        live_base,
                    ),
                ).rowcount
                if not count:
                    db.execute(
                        "UPDATE contexts SET pending=?,known=? WHERE ctx=? AND base IS NOT ?",
                        (main, main, j["ctx"], main),
                    )
            repo.run("update-ref", "-d", pinnedref)
            return {"oid": main, "deviceCommit": device_commit, "needsApply": bool(pending) or not count}

    def _download(self, j, repo, head, tmp):
        from note_sync_snapshot import apply, load_tree

        if not head:
            raise SyncError("远端还没有已发布的笔记。", 404)
        data = load_tree(repo.materialize(head, tmp / "download"))
        dest = Path(j["source"])
        if dest.exists():
            # A live reader can have unpublished drafts for this PDF. Reuse only the original here.
            from pdf_backend import digest_file

            if digest_file(dest) != data["pdfSha256"]:
                raise SyncError("本地 PDF 与远端原文哈希不匹配。", 409)
            self.store.execute(
                "UPDATE contexts SET pending=?,known=?,verified=1 WHERE ctx=?", (head, head, j["ctx"])
            )
            return {
                "pdfPath": str(dest),
                "sha256": data["pdfSha256"],
                "oid": head,
                "reused": True,
                "needsApply": True,
            }
        else:
            apply(
                dest,
                tmp / "download",
                expected_sha=data["pdfSha256"],
                state_dir=self.store.root / "transactions",
                lineage_root=self.store.data,
            )
        self.store.execute("UPDATE contexts SET base=?,known=?,verified=1 WHERE ctx=?", (head, head, j["ctx"]))
        return {"pdfPath": str(dest), "sha256": data["pdfSha256"], "oid": head}

    def once(self):
        now = time.time()
        with self.store.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            # Maintain the original order for each binding when a network failure is retried.
            row = db.execute(
                """SELECT j.* FROM jobs j WHERE j.state IN ('queued','retry') AND j.next<=?
                AND NOT EXISTS(SELECT 1 FROM jobs k WHERE k.ctx=j.ctx AND k.created<j.created
                AND k.state IN ('queued','running','retry')) ORDER BY j.created LIMIT 1""",
                (now,),
            ).fetchone()
            if not row:
                return False
            j = dict(row)
            db.execute("UPDATE jobs SET state='running',attempt=attempt+1 WHERE id=?", (j["id"],))
        try:
            result = self.run(j)
        except Paused:
            self.store.execute("UPDATE jobs SET state='paused' WHERE id=?", (j["id"],))
        except Exception as exc:
            msg = str(exc)[:600]
            # A CAS race is retried against newly fetched refs. A hash mismatch never loops.
            retry = isinstance(exc, (OSError, sqlite3.OperationalError)) or (
                isinstance(exc, SyncError)
                and (exc.status in (408, 429, 500, 502, 503, 504) or exc.status == 409 and "先推送" in msg)
            )
            if isinstance(exc, SyncError) and exc.status == 401:
                state = "paused"
            else:
                state = "retry" if retry else "failed"
            self.store.execute(
                "UPDATE jobs SET state=?,error=?,next=? WHERE id=?",
                (state, msg, now + min(300, 2 ** min(j["attempt"] + 1, 8)), j["id"]),
            )
            invalid = isinstance(exc, SyncError) and exc.status in (401, 403, 404, 422)
            self.store.execute(
                "UPDATE contexts SET problem=?,verified=CASE WHEN ? THEN 0 ELSE verified END WHERE ctx=?",
                (msg, int(invalid), j["ctx"]),
            )
        else:
            self.store.execute(
                "UPDATE jobs SET state='done',result=?,error='' WHERE id=?", (encode(result), j["id"])
            )
            if j["action"] == "push":
                shutil.rmtree(self.store.root / "outbox" / j["id"], ignore_errors=True)
        return True


def main(argv=None):
    from note_sync_client import NoteSyncClient

    parser = argparse.ArgumentParser(description="PDF Noter background synchronization")
    parser.add_argument("--data-dir", required=True)
    args = parser.parse_args(argv)
    client = NoteSyncClient(args.data_dir, worker_command=False)
    store = client.store
    with exclusive(store.root / "worker.lock") as owner:
        if not owner:
            return 0
        with store.connect() as db:
            db.execute("CREATE TABLE IF NOT EXISTS worker(id INTEGER PRIMARY KEY, beat REAL, launching REAL)")
            db.execute("INSERT OR IGNORE INTO worker VALUES(1,0,0)")
            db.execute("UPDATE jobs SET state='queued' WHERE state='running'")
        processor = Processor(client)
        try:
            while store.config()["experimental"]:
                store.execute("UPDATE worker SET beat=? WHERE id=1", (time.time(),))
                if not processor.once():
                    time.sleep(1)
        finally:
            store.execute("UPDATE worker SET beat=0,launching=0 WHERE id=1")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
