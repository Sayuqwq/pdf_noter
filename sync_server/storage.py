"""Git repositories on the designated USB filesystem. One logical path owns one repository."""

import contextlib
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import sqlite3
import stat
import subprocess
import tempfile
import time
import unicodedata
import uuid


SHA = re.compile(r"[0-9a-f]{64}")


class SyncError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


def note_path(value):
    if not isinstance(value, str) or not value.startswith("/") or len(value.encode("utf-8")) > 3072:
        raise SyncError(400, "Use an absolute note path such as /books/title.")
    value = unicodedata.normalize("NFC", value)
    parts = value[1:].split("/")
    if len(parts) > 64 or any(
        part in ("", ".", "..") or part.casefold() in (".git", ".pdfnoter") or "\\" in part
        or len(part.encode("utf-8")) > 240 or any(ord(c) < 32 or ord(c) == 127 for c in part)
        for part in parts
    ):
        raise SyncError(400, "Invalid note path component.")
    return value


class UsbStore:
    def __init__(self, mount, uuid):
        self.mount = Path(mount)
        self.uuid = uuid
        if not self.mount.is_absolute() or self.mount == Path("/") or not re.fullmatch(r"[a-zA-Z0-9-]+", uuid):
            raise ValueError("Specify the absolute USB mount point and its filesystem UUID.")

    @contextlib.contextmanager
    def open(self):
        # Keep the opened filesystem pinned for the transaction even during a lazy unmount.
        try:
            device = os.stat("/dev/disk/by-uuid/" + self.uuid)
            if not stat.S_ISBLK(device.st_mode) or not self.mount.is_mount() or self.mount.is_symlink():
                raise OSError("USB mount unavailable")
            descriptor = os.open(self.mount, os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY)
        except OSError as error:
            raise SyncError(503, "The configured USB drive is unavailable.") from error
        try:
            if os.fstat(descriptor).st_dev != device.st_rdev:
                raise SyncError(503, "The configured USB filesystem is unavailable.")
            try:
                data_fd = os.open("PDFNoterSync", os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY, dir_fd=descriptor)
            except OSError as error:
                raise SyncError(503, "The USB notes directory is unavailable.") from error
            try:
                # systemd intentionally mounts the parent read-only, opening only this subtree for writes.
                if os.fstat(data_fd).st_dev != device.st_rdev or os.fstatvfs(data_fd).f_flag & os.ST_RDONLY:
                    raise SyncError(503, "The configured USB notes directory is unavailable or read-only.")
                yield Path("/proc", str(os.getpid()), "fd", str(data_fd))
            finally:
                os.close(data_fd)
        finally:
            os.close(descriptor)


def git(*args, **options):
    return subprocess.run(["git", *map(str, args)], stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                          check=True, **options).stdout


def repository(root, path):
    return root.joinpath("notes", *path[1:].split("/"), ".pdfnoter", "repo.git")


def current_sha(repo, initial):
    if not repo.is_dir():
        raise SyncError(503, "The registered repository is missing from the USB drive.")
    cmd = ["git", "-C", str(repo), "rev-parse", "--verify", "--quiet", "refs/heads/main"]
    head = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if head.returncode == 1:
        return initial
    head.check_returncode()
    oid = head.stdout.decode("ascii").strip()
    return json.loads(git("-C", repo, "show", oid + ":manifest.json"))["pdfSha256"]


class Catalog:
    def __init__(self, root):
        self.root = root
        self.db = sqlite3.connect(str(root / "catalog.sqlite3"), timeout=30)
        self.db.execute("CREATE TABLE IF NOT EXISTS notes(id TEXT PRIMARY KEY, path TEXT UNIQUE, initial TEXT NOT NULL)")

    def close(self):
        self.db.close()

    def devices(self, token_hash, device_id=None, alias=None, *, push=False):
        """Assign a stable, token-scoped ordinal at the first authenticated contact."""
        group = hashlib.sha256(("pdfnoter-devices-v1:" + token_hash).encode("ascii")).hexdigest()
        if device_id is not None:
            if not isinstance(device_id, str) or str(uuid.UUID(device_id)) != device_id:
                raise SyncError(400, "Invalid device ID.")
            if (not isinstance(alias, str) or not alias.strip() or len(alias) > 80 or
                    any(ord(c) < 32 or ord(c) == 127 or c in "<>" for c in alias)):
                raise SyncError(400, "Invalid device alias.")
            alias = alias.strip()
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            self.db.execute("""CREATE TABLE IF NOT EXISTS devices(
                realm TEXT NOT NULL, device_id TEXT NOT NULL, number INTEGER NOT NULL,
                alias TEXT NOT NULL, joined INTEGER NOT NULL, seen INTEGER NOT NULL,
                PRIMARY KEY(realm,device_id), UNIQUE(realm,number))""")
            if device_id:
                now = time.time_ns() // 1000000
                existing = self.db.execute("SELECT number FROM devices WHERE realm=? AND device_id=?",
                                           (group, device_id)).fetchone()
                if existing:
                    # A delayed Git commit can carry an obsolete author name.
                    self.db.execute("""UPDATE devices SET seen=MAX(seen,?),
                                      alias=CASE WHEN ? THEN alias ELSE ? END
                                      WHERE realm=? AND device_id=?""", (now, push, alias, group, device_id))
                else:
                    number = self.db.execute("SELECT COALESCE(MAX(number),0)+1 FROM devices WHERE realm=?",
                                             (group,)).fetchone()[0]
                    self.db.execute("INSERT INTO devices VALUES(?,?,?,?,?,?)",
                                    (group, device_id, number, alias, now, now))
            if push:
                return
            rows = self.db.execute("SELECT device_id,number,alias,joined,seen FROM devices "
                                   "WHERE realm=? ORDER BY number", (group,)).fetchall()
        return {"devices": [dict(deviceId=key, number=number, alias=name, joinedAt=joined, lastSeenAt=seen)
                            for key, number, name, joined, seen in rows]}

    def list(self):
        return [self.describe(row) for row in self.db.execute("SELECT id, path, initial FROM notes ORDER BY path")]

    def lookup(self, key, *, by_id=False):
        field = "id" if by_id else "path"
        return self.db.execute("SELECT id, path, initial FROM notes WHERE " + field + "=?", (key,)).fetchone()

    def describe(self, row):
        if row is None:
            raise SyncError(404, "Note not found.")
        key, path, initial = row
        return {"path": path, "sha256": current_sha(repository(self.root, path), initial),
                "gitUrl": "git/" + key + ".git"}

    def register(self, path, sha):
        path = note_path(path)
        if not isinstance(sha, str) or not SHA.fullmatch(sha):
            raise SyncError(400, "A lowercase PDF SHA-256 is required.")
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            row = self.lookup(path)
            if row:
                result = self.describe(row)
                if result["sha256"] != sha:
                    raise SyncError(409, "This path belongs to a different PDF SHA-256.")
                return 200, result
            key = hashlib.sha256(path.encode("utf-8")).hexdigest()
            folder = self.root / "notes"
            for part in ("", *path[1:].split("/")):
                folder = folder / part
                if folder.is_symlink():
                    raise SyncError(409, "Unexpected symbolic link in USB note tree.")
                folder.mkdir(exist_ok=True)
            target = repository(self.root, path)
            if target.parent.is_symlink() or target.is_symlink():
                raise SyncError(409, "Unexpected symbolic link at note path.")
            if target.parent.exists():
                # A power loss can occur after the atomic directory rename and before the catalog commit.
                if (not target.is_dir() or git("-C", target, "config", "pdfnoter.initialsha").strip() != sha.encode()
                        or git("-C", target, "config", "pdfnoter.pathid").strip() != key.encode()):
                    raise SyncError(409, "The USB note directory already belongs to another binding.")
            else:
                stage = Path(tempfile.mkdtemp(prefix=".register-", dir=self.root))
                try:
                    repo = stage / "repo.git"
                    git("init", "--quiet", "--bare", repo)
                    git("-C", repo, "symbolic-ref", "HEAD", "refs/heads/main")
                    for name, value in (("pdfnoter.initialsha", sha), ("pdfnoter.pathid", key),
                                        ("core.logAllRefUpdates", "true"), ("core.fsync", "committed"),
                                        ("receive.denyDeletes", "true"),
                                        ("receive.denyNonFastForwards", "true"), ("receive.fsckObjects", "true"),
                                        ("http.receivepack", "true")):
                        git("-C", repo, "config", name, value)
                    os.replace(stage, target.parent)
                finally:
                    if stage.exists():
                        shutil.rmtree(stage)
            self.db.execute("INSERT INTO notes VALUES (?,?,?)", (key, path, sha))
            return 201, self.describe((key, path, sha))
