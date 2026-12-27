"""Portable notes next to a PDF. No PDF bytes or machine-local paths are stored."""
from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path
import re
import tempfile
import time
import zipfile


SIDECAR_VERSION = 18
AI_SUMMARY_MAX_LENGTH = 320


def empty_ai_history():
    return {"cursor": 0, "batches": []}


def ai_history_records(history):
    for batch in history["batches"]:
        for change in batch["changes"]:
            for side in ("before", "after"):
                if change[side] is not None:
                    yield change[side]


class SidecarError(Exception):
    def __init__(self, message, status=400):
        super().__init__(message)
        self.status = status


def notes_path(pdf_path):
    return Path(str(pdf_path) + ".notes.zip")


@contextmanager
def locked(path):
    # A shared OS lock also coordinates separate application data directories.
    # Keep lock files outside the book folder; deleting them can split a lock.
    directory = Path(tempfile.gettempdir()) / "pdf-noter-sidecar-locks"
    directory.mkdir(exist_ok=True)
    key = hashlib.sha256(os.path.normcase(str(Path(path).resolve())).encode("utf-8")).hexdigest()
    stream = open(directory / (key + ".lock"), "a+b")
    acquired = False
    try:
        if stream.seek(0, 2) == 0:
            stream.write(b"0")
            stream.flush()
        deadline = time.monotonic() + 5
        while True:
            stream.seek(0)
            try:
                if os.name == "nt":
                    import msvcrt
                    msvcrt.locking(stream.fileno(), msvcrt.LK_NBLCK, 1)
                else:
                    import fcntl
                    fcntl.flock(stream.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
                acquired = True
                break
            except OSError:
                if time.monotonic() >= deadline:
                    raise SidecarError("另一窗口正在保存这份依附批注，请稍后重试。", 409)
                time.sleep(.05)
        yield
    finally:
        if acquired:
            stream.seek(0)
            if os.name == "nt":
                import msvcrt
                msvcrt.locking(stream.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                import fcntl
                fcntl.flock(stream.fileno(), fcntl.LOCK_UN)
        stream.close()


@contextmanager
def read_package(path, fingerprint, page_count):
    archive = None
    try:
        archive = zipfile.ZipFile(str(path))
        entries = archive.infolist()
        names = [entry.filename for entry in entries]
        allowed = re.compile(r"(?:annotations\.json|assets/[a-f0-9]{64}\.(?:png|svg))\Z")
        if (len(entries) > 10001 or len(names) != len(set(names)) or
                any(not allowed.fullmatch(name) for name in names) or "annotations.json" not in names):
            raise SidecarError("依附批注包含无效或重复的文件，未覆盖原文件。")
        if (sum(entry.file_size for entry in entries) > 1024 ** 3 or
                archive.getinfo("annotations.json").file_size > 16 * 1024 ** 2):
            raise SidecarError("依附批注超过大小上限，未覆盖原文件。")
        data = json.loads(archive.read("annotations.json").decode("utf-8"))
        if (not isinstance(data, dict) or data.get("format") != "pdf-noter-sidecar" or
                type(data.get("version")) is not int or not 1 <= data["version"] <= SIDECAR_VERSION or
                type(data.get("revision")) is not int or
                data["revision"] < 0 or not isinstance(data.get("updatedAt"), str)):
            raise SidecarError("依附批注格式不受支持，未覆盖原文件。")
        if data.get("pdf") != {"sha256": fingerprint, "pageCount": page_count}:
            raise SidecarError("依附批注与这份 PDF 不匹配，请检查文件是否被替换。", 409)
    except SidecarError:
        if archive is not None:
            archive.close()
        raise
    except Exception as error:
        if archive is not None:
            archive.close()
        raise SidecarError("无法读取 PDF 旁的依附批注，原文件已保留。") from error
    try:
        yield data, archive
    finally:
        archive.close()


def write_package(path, data, assets, *, temporary_dir=None):
    """Write a complete package, fsync, then atomically replace the old revision."""
    path = Path(path)
    temporary = None
    try:
        payload = json.dumps(data, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode("utf-8")
        if (len(payload) > 16 * 1024 ** 2 or len(assets) > 10000 or
                len(payload) + sum(Path(source).stat().st_size for source in assets.values()) > 1024 ** 3):
            raise SidecarError("依附批注超过大小上限，未覆盖原文件。", 413)
        descriptor, name = tempfile.mkstemp(prefix="." + path.name[:80] + "-", suffix=".tmp",
                                            dir=str(temporary_dir or path.parent))
        temporary = Path(name)
        with os.fdopen(descriptor, "w+b") as stream:
            with zipfile.ZipFile(stream, "w", compression=zipfile.ZIP_STORED) as archive:
                archive.writestr("annotations.json", payload,
                                 compress_type=zipfile.ZIP_DEFLATED)
                # PNG assets are already compressed; don't recompress on each save.
                for asset_id, source in sorted(assets.items()):
                    archive.write(str(source), "assets/" + asset_id + Path(source).suffix)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(str(temporary), str(path))
    except OSError as error:
        raise SidecarError("无法在 PDF 旁保存批注，请检查目录写入权限和磁盘空间。未保存编辑已保留为草稿。", 507) from error
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)
