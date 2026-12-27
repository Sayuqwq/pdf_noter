"""Local SQLite journal and immutable close handoffs for PDF Noter sync."""

from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path
import platform
import shutil
import sqlite3
import sys
import tempfile
import time
import uuid

from note_sync_git import SyncError
from sidecar import locked, notes_path


def encode(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


def sync_scratch(fallback):
    """Use the portable application's scratch area, never the launch directory."""
    fallback = Path(fallback)
    install = os.environ.get("PDF_NOTER_INSTALL_ROOT")
    if not install and sys.platform.startswith("linux") and Path(__file__).parent.name=="app":
        install = Path(__file__).resolve().parents[1]
    if install and Path(install).is_absolute():
        root = Path(install)
        candidate = root/"data"/"note-sync"/"tmp" if os.name=="nt" else root/".pdfnoter-tmp"
        try:
            candidate.mkdir(mode=0o700,parents=True,exist_ok=True)
            private = os.name=="nt" or (candidate.stat().st_uid==os.getuid() and not candidate.stat().st_mode & 0o077)
            if (private and candidate.resolve()==root.resolve()/candidate.relative_to(root)
                    and candidate.is_dir() and os.access(candidate,os.W_OK|os.X_OK)):
                return candidate
        except OSError:
            pass  # Read-only package, e.g. a Flatpak. Use private application data.
    fallback.mkdir(mode=0o700,parents=True,exist_ok=True)
    return fallback


def require_download_directory(dest):
    """Do not create test files or download any data for a known unwritable destination."""
    if not dest.parent.is_dir() or not os.access(dest.parent,os.W_OK|os.X_OK):
        raise PermissionError(13,"PDF 保存目录不可写",str(dest.parent))
    if os.name=="nt":
        # os.access on Windows may only reflect the read-only attribute.
        # Request FILE_ADD_FILE on the existing directory without creating a file.
        import ctypes
        from ctypes import wintypes
        kernel=ctypes.WinDLL("kernel32",use_last_error=True)
        open_dir=kernel.CreateFileW
        open_dir.restype=wintypes.HANDLE
        open_dir.argtypes=(wintypes.LPCWSTR,wintypes.DWORD,wintypes.DWORD,ctypes.c_void_p,
                           wintypes.DWORD,wintypes.DWORD,wintypes.HANDLE)
        handle=open_dir(str(dest.parent),2,7,None,3,0x02000000,None)
        if handle==ctypes.c_void_p(-1).value:
            if ctypes.get_last_error() in (5,19):
                raise PermissionError(13,"PDF 保存目录不可写",str(dest.parent))
        else:
            kernel.CloseHandle(wintypes.HANDLE(handle))


def atomic_json(path, value):
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    tmp = None
    try:
        with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, delete=False) as out:
            tmp = Path(out.name)
            out.write(encode(value))
            out.flush()
            os.fsync(out.fileno())
        os.replace(tmp, path)
    finally:
        if tmp:
            tmp.unlink(missing_ok=True)


def device_identity():
    # Stable across app updates, a portable directory copied to a second machine, and per-PDF copies.
    if os.name == "nt":
        import winreg

        with winreg.OpenKey(
            winreg.HKEY_LOCAL_MACHINE,
            r"SOFTWARE\Microsoft\Cryptography",
            access=winreg.KEY_READ | winreg.KEY_WOW64_64KEY,
        ) as key:
            key = winreg.QueryValueEx(key, "MachineGuid")[0]
    else:
        key = next(
            (
                p.read_text().strip()
                for p in (Path("/etc/machine-id"), Path("/var/lib/dbus/machine-id"))
                if p.exists() and p.read_text().strip()
            ),
            None,
        )
    if not key:
        # Some Linux hosts deliberately omit machine-id. Create a user-specific ID once.
        directory = Path.home() / ".local" / "state" / "PDFNoter"
        directory.mkdir(parents=True, exist_ok=True, mode=0o700)
        file = directory / "machine-id"
        with locked(file):
            if not file.exists():
                file.write_text(str(uuid.uuid4()), encoding="ascii")
            key = file.read_text(encoding="ascii")
    return str(uuid.uuid5(uuid.UUID("6faab60d-ce6c-46b8-8a87-5556ff988938"), str(key).strip().lower()))


class Store:
    @property
    def scratch(self):
        return sync_scratch(self.root/"tmp")

    def __init__(self, data_dir, device=None):
        self.data = Path(data_dir).resolve()
        self.root = self.data / "note-sync"
        self.root.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.dbpath = self.root / "journal.db"
        with self.connect() as db:
            db.execute("PRAGMA journal_mode=WAL")
            db.executescript("""
                CREATE TABLE IF NOT EXISTS config(id INTEGER PRIMARY KEY, value TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS credentials(origin TEXT PRIMARY KEY, token BLOB NOT NULL);
                CREATE TABLE IF NOT EXISTS bindings(doc TEXT PRIMARY KEY, ctx TEXT UNIQUE NOT NULL, pdf TEXT NOT NULL,
                  enabled INTEGER NOT NULL, url TEXT NOT NULL, path TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS contexts(ctx TEXT PRIMARY KEY, url TEXT NOT NULL, path TEXT NOT NULL,
                  base TEXT, known TEXT, pending TEXT, verified INTEGER DEFAULT 0, problem TEXT DEFAULT '',
                  history TEXT DEFAULT '[]', conflict TEXT);
                CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY, doc TEXT NOT NULL,ctx TEXT NOT NULL,action TEXT NOT NULL,
                  state TEXT NOT NULL, remote TEXT NOT NULL,path TEXT NOT NULL,source TEXT NOT NULL,
                  error TEXT DEFAULT '', attempt INTEGER DEFAULT 0, next REAL DEFAULT 0, created REAL NOT NULL,
                  result TEXT NOT NULL DEFAULT '{}',automatic INTEGER NOT NULL DEFAULT 0);
                CREATE INDEX IF NOT EXISTS sync_due ON jobs(state,next,created);
                CREATE TABLE IF NOT EXISTS remote_failures(
                    remote TEXT PRIMARY KEY, kind TEXT NOT NULL, message TEXT NOT NULL,
                    since REAL NOT NULL, attempts INTEGER NOT NULL, retry_at REAL, reported REAL NOT NULL);
                CREATE TABLE IF NOT EXISTS captured_jobs(job TEXT PRIMARY KEY,base TEXT,predecessor TEXT);
                CREATE TABLE IF NOT EXISTS job_tabs(job TEXT PRIMARY KEY,slot INTEGER NOT NULL);
                CREATE TABLE IF NOT EXISTS pending_reviews(ctx TEXT PRIMARY KEY, tip TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS review_backups(job TEXT PRIMARY KEY);
                CREATE TABLE IF NOT EXISTS device_lists(scope TEXT PRIMARY KEY, roster TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS object_edits(doc TEXT NOT NULL, object_id TEXT NOT NULL,
                  stamp TEXT NOT NULL, saved TEXT NOT NULL, device TEXT NOT NULL, PRIMARY KEY(doc,object_id));
                CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY,ctx TEXT NOT NULL,data TEXT NOT NULL,
                  seen INTEGER NOT NULL DEFAULT 0, dedup TEXT UNIQUE NOT NULL);
            """)
            host = device_identity()
            saved = db.execute("SELECT value FROM config WHERE id=1").fetchone()
            if saved is None:
                db.execute(
                    "INSERT OR IGNORE INTO config VALUES(1,?)",
                    (
                        encode(
                            dict(
                                url="",
                                autoSync=True,
                                experimental=False,
                                deviceId=device or host,
                                deviceName=platform.node() or "PDF Noter",
                                hostMark=host,
                            )
                        ),
                    ),
                )
            else:
                config = json.loads(saved["value"])
                # Restore an interrupted legacy worker handover before serving any settings.
                if config.pop("resumeAfterWorkerUpgrade", False):
                    config["experimental"] = True
                    db.execute("UPDATE config SET value=? WHERE id=1 AND value=?", (encode(config), saved["value"]))
                if config.get("hostMark", host) != host:
                    # A copied portable data directory must not impersonate the other computer.
                    config.update(
                        deviceId=device or host, deviceName=platform.node() or "PDF Noter", hostMark=host
                    )
                    db.execute("DELETE FROM credentials")
                    db.execute("DELETE FROM remote_failures")
                    db.execute("UPDATE jobs SET state='paused' WHERE state IN ('queued','running','retry')")
                    db.execute("UPDATE config SET value=? WHERE id=1", (encode(config),))
        if os.name != "nt":
            self.root.chmod(0o700)
            self.dbpath.chmod(0o600)
        for part in ("mirrors", "outbox", "tmp"):
            (self.root / part).mkdir(exist_ok=True, mode=0o700)

    @contextmanager
    def connect(self):
        db = sqlite3.connect(self.dbpath, timeout=10)
        db.row_factory = sqlite3.Row
        try:
            with db:
                yield db
        finally:
            db.close()

    def one(self, query, params=()):
        with self.connect() as db:
            row = db.execute(query, params).fetchone()
        return dict(row) if row else None

    def rows(self, query, params=()):
        with self.connect() as db:
            return [dict(r) for r in db.execute(query, params)]

    def execute(self, query, params=()):
        with self.connect() as db:
            return db.execute(query, params).rowcount

    @staticmethod
    def read_config(db):
        config = json.loads(db.execute("SELECT value FROM config WHERE id=1").fetchone()[0])
        if config.pop("resumeAfterWorkerUpgrade",False):
            config["experimental"] = True
        return config

    def config(self):
        with self.connect() as db:
            config = self.read_config(db)
        config.pop("hostMark", None)
        return config

    @staticmethod
    def secret_key(url):
        from note_sync_git import origin

        return encode(origin(url))

    def token(self, url):
        row = self.one("SELECT token FROM credentials WHERE origin=?", (self.secret_key(url),))
        if not row:
            return ""
        return _protect(bytes(row["token"]), False).decode("utf-8")

    def put_token(self, db, url, value):
        db.execute("DELETE FROM remote_failures WHERE remote=?", (url,))
        if value == "":
            db.execute("DELETE FROM credentials WHERE origin=?", (self.secret_key(url),))
        else:
            if (
                not isinstance(value, str)
                or len(value) > 4096
                or not value.isascii()
                or any(ord(c) < 33 or ord(c) > 126 for c in value)
            ):
                raise SyncError("令牌含有无效字符。")
            db.execute(
                "INSERT OR REPLACE INTO credentials VALUES(?,?)",
                (self.secret_key(url), _protect(value.encode(), True)),
            )

    @staticmethod
    def failed_remote(db, url, issue):
        # One retry clock per service, shared by every tab and the detached worker.
        now = time.time()
        prior = db.execute("SELECT * FROM remote_failures WHERE remote=?", (url,)).fetchone()
        same = prior and issue.kind == prior["kind"]
        attempts = prior["attempts"] + 1 if same else 1
        since = prior["since"] if same else now
        retry_at = now + min(300, 5 * 2 ** min(attempts-1, 6)) if issue.kind == "offline" else None
        db.execute("INSERT OR REPLACE INTO remote_failures VALUES(?,?,?,?,?,?,?)",
                   (url, issue.kind, str(issue), since, attempts, retry_at, now))

    def remote_issues(self, url=None):
        rows = self.rows("SELECT * FROM remote_failures" + (" WHERE remote=?" if url else ""),
                         (url,) if url else ())
        return {r["remote"]: dict(kind=r["kind"], message=r["message"], since=round(r["since"]*1000),
                                 retryAt=round(r["retry_at"]*1000) if r["retry_at"] is not None else None)
                for r in rows}

    def local_issues(self,ctx=None):
        rows=self.rows("SELECT ctx,result FROM jobs WHERE state='blocked'"+
                       (" AND ctx=?" if ctx else "")+" ORDER BY created DESC", (ctx,) if ctx else ())
        return {row["ctx"]:json.loads(row["result"])["localIssue"] for row in rows}

    def add_event(self, ctx, key, **data):
        self.execute(
            "INSERT OR IGNORE INTO events(ctx,data,dedup) VALUES(?,?,?)", (ctx, encode(data), ctx + ":" + key)
        )

    @staticmethod
    def finish_review(db, ctx):
        # Old close snapshots may still be queued. Keep their device history,
        # but never let them overwrite the explicit decision on main.
        db.execute("""INSERT OR IGNORE INTO review_backups(job) SELECT id FROM jobs
                   WHERE ctx=? AND action='push' AND state IN ('queued','retry','running','paused','blocked')""",(ctx,))
        db.execute("DELETE FROM pending_reviews WHERE ctx=?", (ctx,))


def _protect(value, encrypt):
    if os.name != "nt":
        return value  # 0700 parent and 0600 database, including WAL siblings.
    import ctypes
    from ctypes import wintypes

    class Blob(ctypes.Structure):
        _fields_ = [("size", wintypes.DWORD), ("data", ctypes.c_void_p)]

    buf = ctypes.create_string_buffer(value)
    src = Blob(len(value), ctypes.addressof(buf))
    out = Blob()
    fn = ctypes.windll.crypt32.CryptProtectData if encrypt else ctypes.windll.crypt32.CryptUnprotectData
    if not fn(ctypes.byref(src), None, None, None, None, 1, ctypes.byref(out)):
        raise SyncError("Windows 无法访问本用户的同步凭据。", 401)
    try:
        return ctypes.string_at(out.data, out.size)
    finally:
        ctypes.windll.kernel32.LocalFree(ctypes.c_void_p(out.data))


def same_pins(first, second):
    """Only coalesce provably identical close snapshots; never hash large files on close."""
    try:
        files = {f.name for f in first.iterdir()}
        if "source.pdf" not in files or files != {f.name for f in second.iterdir()}:
            return False
        for name in files:
            left, right = first/name, second/name
            if not left.is_file() or not right.is_file():
                return False
            if not left.samefile(right):
                if max(left.stat().st_size,right.stat().st_size)>1024*1024 or left.read_bytes()!=right.read_bytes():
                    return False
        return True
    except OSError:
        return False


def freeze(pdf, destination, lineage_root):
    """Pin bytes before returning to the reader. Sidecar saves atomically replace the pinned file."""
    pdf = Path(pdf).resolve(strict=True)
    destination.mkdir(mode=0o700)
    target = destination / "source.pdf"
    from note_sync_snapshot import lineage_path

    def pin(src, dst):
        try:
            os.link(src, dst)
        except OSError:
            shutil.copyfile(src, dst)

    with locked(notes_path(pdf)):
        pin(pdf, target)
        side = notes_path(pdf)
        if side.exists():
            pin(side, notes_path(target))
        translations = Path(str(pdf) + ".translations.db")
        if translations.exists():
            # SQLite backup takes a consistent view including a live WAL.
            source = sqlite3.connect(translations.as_uri() + "?mode=ro", uri=True)
            copy = sqlite3.connect(str(target) + ".translations.db")
            try:
                source.backup(copy)
            finally:
                copy.close()
                source.close()
        lineage = lineage_path(lineage_root, pdf)
        if lineage.exists():
            out = lineage_path(destination, target)
            out.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(lineage, out)
    return target
