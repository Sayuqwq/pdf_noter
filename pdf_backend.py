"""Local PDF storage and bounded, single-threaded MuPDF rendering.

Only the executor thread may touch fitz objects, including their destruction.
Public methods return plain Python values or bytes, never engine objects.
"""
import hashlib
import gc
import io
import json
import stat as stat_module
import math
import os
from pathlib import Path
import re
import shutil
import sqlite3
import tempfile
import threading
import time
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor, TimeoutError as FutureTimeout
from datetime import datetime, timezone
import zipfile

from sidecar import (AI_SUMMARY_MAX_LENGTH, SIDECAR_VERSION, SidecarError, ai_history_records, empty_ai_history,
                     locked, notes_path, read_package, write_package)
from outline_destinations import outline_items, page_links
from external_links import BROWSERS
import document_files


BACKUP_VERSION = SIDECAR_VERSION
CARD_DISPLAY_VERSION = 2
VIEW_CANVAS_SCALE_RANGE = (.04, 8)
HIGHLIGHT_STYLES = ("light", "underline", "marker", "double", "dotted", "dashed", "wave", "textColor", "del", "outline", "handDrawnCircle", "mosaic")
DRAFT_MAX_BYTES = 64 * 1024 * 1024

class ApiError(Exception):
    def __init__(self, message, status=400):
        super().__init__(message)
        self.status = status


class RequestCancelled(Exception):
    """The HTTP reader disconnected; no response should be written."""


def timestamp():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds")


def digest_file(path, progress=None):
    result = hashlib.sha256()
    with open(path, "rb") as stream:
        if progress:
            total = os.fstat(stream.fileno()).st_size
            progress("hash", 0, total)
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            result.update(block)
            if progress:
                progress("hash", stream.tell(), total)
    return result.hexdigest()


def validate_stored_png(path, pixel_limit):
    """Accept the static RGBA container written by _add_asset across zlib builds."""
    from PIL import Image
    size = path.stat().st_size
    if size > pixel_limit * 5 + 4 * 1024 ** 2:
        raise ApiError("Archived PNG exceeds the image size limit")
    with path.open("rb") as stream:
        if stream.read(8) != b"\x89PNG\r\n\x1a\n":
            raise ApiError("Invalid archived PNG")
        saw_data = False
        saw_profile = False
        complete = False
        for index in range(65536):
            header = stream.read(8)
            if len(header) != 8:
                break
            length = int.from_bytes(header[:4], "big")
            kind = header[4:]
            end = stream.tell() + length + 4
            if end > size:
                break
            if index == 0 and kind == b"IHDR" and length == 13:
                ihdr = stream.read(13)
                if ihdr[8:] != bytes((8, 6, 0, 0, 0)):
                    break
            elif index and kind == b"iCCP" and not saw_profile and not saw_data and length <= 4 * 1024 ** 2:
                saw_profile = True
            elif index and kind == b"IDAT":
                saw_data = True
            elif saw_data and kind == b"IEND" and length == 0 and end == size:
                complete = stream.read(4) == b"\xaeB\x60\x82"
                break
            else:
                break
            stream.seek(end)
        if not complete:
            raise ApiError("Invalid static archived PNG structure")
    with Image.open(path) as image:
        if image.mode != "RGBA" or image.width * image.height > pixel_limit:
            raise ApiError("Image exceeds the expected RGBA pixel limits")
        image.verify()
    with Image.open(path) as image:
        image.load()


def valid_id(value):
    if not isinstance(value, str) or not re.fullmatch(r"[a-f0-9]{64}", value):
        raise ApiError("Invalid resource ID")
    return value


def validate_ai_versions(audit, pages, batches, cursor, version):
    def integer(value, low, high):
        return type(value) is int and low <= value <= high

    def identifier(key):
        return isinstance(key, str) and 0 < len(key) <= 256

    def counts(value, keys):
        return isinstance(value, dict) and set(value) == set(keys) and all(
            integer(n, 0, 100000) for n in value.values())

    if not isinstance(audit, dict) or set(audit) != {"versions", "current"} or not isinstance(audit["versions"], list):
        raise ApiError("Invalid AI version history")
    versions = audit["versions"]
    if not integer(audit["current"], 0, len(versions)):
        raise ApiError("Invalid current AI version")
    original_kinds = {"highlight", "region", "text", "link"}
    kinds = original_kinds | {"ink","image"} if version >= 16 else original_kinds
    required = {"id", "parent", "at", "pages", "counts", "ops", "origins", "adopted"}
    allowed = required | {"summary"} if version >= 16 else required
    by_id = {}
    for index, entry in enumerate(versions, 1):
        if (not isinstance(entry, dict) or not required <= entry.keys() <= allowed
                or not identifier(entry["id"]) or entry["id"] in by_id or not integer(entry["parent"], 0, index-1)):
            raise ApiError("Invalid AI version identity")
        if "summary" in entry:
            summary = entry["summary"]
            if not isinstance(summary, str) or not summary.strip() or len(summary) > AI_SUMMARY_MAX_LENGTH:
                raise ApiError("Invalid AI version summary")
        by_id[entry["id"]] = index
        period, stamp = entry["pages"], entry["at"]
        if period is not None and (not isinstance(period, list) or len(period) != 2 or
                                   not integer(period[0], 1, pages) or not integer(period[1], period[0], pages)):
            raise ApiError("Invalid AI version page range")
        if stamp is not None and (not isinstance(stamp, str) or not re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z", stamp)):
            raise ApiError("Invalid AI version date")
        if entry["counts"] is not None and (not isinstance(entry["counts"], dict) or
                not original_kinds | {"total"} <= entry["counts"].keys() <= kinds | {"total"} or
                not counts(entry["counts"], entry["counts"].keys()) or
                sum(entry["counts"].get(k, 0) for k in kinds) > entry["counts"]["total"]):
            raise ApiError("Invalid AI version counts")
        if entry["ops"] is not None and not counts(entry["ops"], {"added", "updated", "deleted"}):
            raise ApiError("Invalid AI version operations")
        origins = entry["origins"]
        if not isinstance(origins, list) or not all(identifier(k) for k in origins) or len(set(origins)) != len(origins):
            raise ApiError("Invalid AI version members")
        remaining = set(origins)
        if not isinstance(entry["adopted"], list):
            raise ApiError("Invalid adopted annotations")
        for note in entry["adopted"]:
            if (not isinstance(note, dict) or set(note) != {"id", "type", "page", "text"} or
                    not identifier(note["id"]) or note["id"] not in remaining or not isinstance(note["type"], str)
                    or note["type"] not in kinds or not integer(note["page"], 1, pages) or
                    not isinstance(note["text"], str) or len(note["text"]) > 160):
                raise ApiError("Invalid adopted annotation")
            remaining.remove(note["id"])
    chain = set()
    index = len(versions)
    while index:
        chain.add(index)
        index = versions[index-1]["parent"]
    current = audit["current"]
    if current and current not in chain:
        raise ApiError("Current AI version is not on the active branch")
    previous = 0
    for i, batch in enumerate(batches):
        n = by_id.get(batch["id"], 0)
        if n not in chain or n <= previous or (i < cursor) != (n <= current):
            raise ApiError("AI version history disagrees with the undo stack")
        previous = n


def validate_ai_scope(scope, page_count):
    if (not isinstance(scope, dict) or set(scope) != {"start", "end", "label"} or
            not isinstance(scope["label"], str) or len(scope["label"]) > 4096):
        raise ApiError("Invalid AI range")
    for point in (scope["start"], scope["end"]):
        if (not isinstance(point, dict) or set(point) != {"pageIndex", "y"} or
                type(point["pageIndex"]) is not int or not 0 <= point["pageIndex"] < page_count or
                type(point["y"]) not in (int, float) or not 0 <= point["y"] <= 1):
            raise ApiError("Invalid AI range endpoint")
    start, end = scope["start"], scope["end"]
    if (start["pageIndex"], start["y"]) >= (end["pageIndex"], end["y"]):
        raise ApiError("AI range must contain a nonempty interval")


class _DocumentUpload:
    """One backend-created temporary upload, hashed while its bytes are written."""
    def __init__(self, backend, path):
        self.backend = backend
        self.path = path
        self.stream = open(path, "wb")
        self.hasher = hashlib.sha256()
        self.size = 0
        self.sealed = False
        self.consumed = False

    def write(self, block):
        if self.sealed:
            raise ApiError("Upload is already closed")
        self.stream.write(block)
        self.hasher.update(block)
        self.size += len(block)

    def seal(self):
        if not self.sealed:
            self.stream.close()
            self.sealed = True

    def cleanup(self):
        self.seal()
        # Only the path originally created by this backend may be consumed/removed.
        if self.path.parent.resolve() != self.backend.root / "tmp":
            raise ApiError("Invalid temporary upload location")
        self.path.unlink(missing_ok=True)


class PdfBackend:
    DEFAULT_OUTLINE_WIDTH = 260
    OUTLINE_WIDTHS = range(160, 8193)
    DEFAULT_COLORS = ("#c0ffb8", "#ffccea", "#adfff1", "#b8eeff",
                      "#ffd0ef", "#d9c3ff", "#a64db4", "#195772")
    TILE_BUDGET = 96 * 1024 * 1024
    TILE_LIMIT = 24
    PAGE_LIMIT = 8
    DOCUMENT_LIMIT = 3
    PIXEL_LIMIT = 4_000_000
    ASSET_PIXEL_LIMIT = 24_000_000

    def __init__(self, data_dir, *, open_progress=None):
        self.open_progress = open_progress
        self.open_outline = None
        self.root = Path(data_dir).resolve()
        self.temp_dir = self.root / "tmp"
        for folder in (self.root, self.root / "documents", self.root / "assets", self.root / "tmp", self.root / "drafts"):
            folder.mkdir(parents=True, exist_ok=True)
        self.executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="mupdf")
        self.slots = threading.BoundedSemaphore(16)
        self.metrics_lock = threading.Lock()
        self.queued_tasks = self.active_tasks = 0
        self.max_queued_tasks = self.max_outstanding_tasks = 0
        self.tasks_submitted = self.tasks_completed = 0
        self.queued_cancelled_tasks = self.completed_after_disconnect = 0
        self.pending_cancellation_cleanup = 0
        self.active_operation = None
        self.active_started = None
        self.last_queue_wait_ms = self.max_queue_wait_ms = self.total_queue_wait_ms = 0.
        self.render_last_ms = self.render_max_ms = self.render_total_ms = 0.
        self.deferred_cleanup = []
        self.closed = False
        self._call(self._initialize)

    def _call(self, function, *args, _cancel_check=None):
        if self.closed:
            raise ApiError("Backend is closed", 503)
        if not self.slots.acquire(blocking=False):
            raise ApiError("Render queue is full; retry shortly", 503)
        release_slot = True
        try:
            if _cancel_check is not None and _cancel_check():
                raise RequestCancelled()
            submitted_at = time.monotonic()
            with self.metrics_lock:
                self.queued_tasks += 1
                self.tasks_submitted += 1
                self.max_queued_tasks = max(self.max_queued_tasks, self.queued_tasks)
                self.max_outstanding_tasks = max(self.max_outstanding_tasks,
                                                 self.queued_tasks + self.active_tasks)
            future = self.executor.submit(self._execute, function, args, submitted_at)
            if _cancel_check is None:
                success, value = future.result()
            else:
                while True:
                    try:
                        success, value = future.result(timeout=.05)
                        break
                    except FutureTimeout:
                        if not _cancel_check():
                            continue
                        if future.cancel():
                            with self.metrics_lock:
                                self.queued_tasks -= 1
                                self.tasks_completed += 1
                                self.queued_cancelled_tasks += 1
                                self.pending_cancellation_cleanup += 1
                            # cancel() leaves its WorkItem in ThreadPoolExecutor's
                            # queue. Hold the admission slot until a worker fence
                            # drains past it, bounding cancelled WorkItems as well.
                            try:
                                self.executor.submit(self._release_cancelled_slot)
                            except RuntimeError:
                                # Executor shutdown raced this disconnected reader;
                                # its finalizer still owns and releases this slot.
                                with self.metrics_lock:
                                    self.pending_cancellation_cleanup -= 1
                            else:
                                release_slot = False
                        else:
                            # Never interrupt or transfer a live native object.
                            # Finish on its worker, then drop the plain result.
                            future.result()
                            with self.metrics_lock:
                                self.completed_after_disconnect += 1
                        raise RequestCancelled()
            if not success:
                raise ApiError(value[0], value[1])
            return value
        finally:
            if release_slot:
                self.slots.release()

    def _release_cancelled_slot(self):
        with self.metrics_lock:
            self.pending_cancellation_cleanup -= 1
        self.slots.release()

    def _execute(self, function, args, submitted_at):
        # Engine exceptions can retain partially constructed Documents through their
        # traceback. Never carry them to HTTP threads, including on malformed uploads.
        started = time.monotonic()
        waited_ms = (started - submitted_at) * 1000
        with self.metrics_lock:
            self.queued_tasks -= 1
            self.active_tasks += 1
            self.active_operation = function.__name__.lstrip("_")
            self.active_started = started
            self.last_queue_wait_ms = waited_ms
            self.max_queue_wait_ms = max(self.max_queue_wait_ms, waited_ms)
            self.total_queue_wait_ms += waited_ms
        try:
            outcome = (True, function(*args))
        except (ApiError, SidecarError) as error:
            outcome = (False, (str(error), error.status))
        except Exception:
            outcome = (False, ("The local service could not complete this operation", 500))
        if not outcome[0] or self.deferred_cleanup:
            gc.collect()  # Release failed-open native handles on the owning worker.
        for path in self.deferred_cleanup[:]:
            try:
                path.unlink(missing_ok=True)
                self.deferred_cleanup.remove(path)
            except OSError:
                pass  # Retry after the next operation, never hide the original error.
        with self.metrics_lock:
            self.active_tasks -= 1
            self.active_operation = None
            self.active_started = None
            self.tasks_completed += 1
        return outcome

    def _initialize(self):
        import fitz
        self.fitz = fitz
        self.db = sqlite3.connect(str(self.root / "library.sqlite3"))
        self.db.row_factory = sqlite3.Row
        # Only the owning service may run schema migration and crash recovery.
        if not self.open_progress:
            self._initialize_catalog()
        self.documents = OrderedDict()
        self.pages = OrderedDict()
        self.tiles = OrderedDict()
        self.tile_bytes = 0
        self.hits = self.misses = self.renders = 0

    def _initialize_catalog(self):
        self.db.execute("PRAGMA journal_mode=WAL")
        self.db.execute("PRAGMA synchronous=FULL")
        self.db.executescript("""
            CREATE TABLE IF NOT EXISTS documents (
                id TEXT PRIMARY KEY, name TEXT NOT NULL, page_count INTEGER NOT NULL,
                geometry TEXT NOT NULL, annotations TEXT NOT NULL DEFAULT '[]',
                revision INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS file_receipts (request TEXT PRIMARY KEY, source TEXT NOT NULL, result TEXT NOT NULL);
        """)
        columns = {row[1] for row in self.db.execute("PRAGMA table_info(documents)")}
        for name, declaration in [("source_path", "TEXT"), ("fingerprint", "TEXT"), ("physical_key", "TEXT"),
                                  ("sidecar_ready", "INTEGER NOT NULL DEFAULT 0"),
                                  ("source_size", "INTEGER"), ("source_mtime_ns", "INTEGER"),
                                  ("last_opened_at", "TEXT"), ("view_state", "TEXT"),
                                  ("card_display_version", "INTEGER NOT NULL DEFAULT 0"),
                                  ("recent_hidden", "INTEGER NOT NULL DEFAULT 0")]:
            if name not in columns:
                self.db.execute("ALTER TABLE documents ADD COLUMN %s %s" % (name, declaration))
        self.db.commit()
        document_files.recover(self)

    def close(self):
        if not self.closed:
            self._call(self._close)
            self.closed = True
            self.executor.shutdown(wait=True)

    def _close(self):
        self.tiles.clear()
        self.pages.clear()
        for document in self.documents.values():
            document.close()
        self.documents.clear()
        self.db.close()

    def new_temp(self, suffix=".upload"):
        descriptor, name = tempfile.mkstemp(dir=str(self.temp_dir), suffix=suffix)
        os.close(descriptor)
        return Path(name)

    def begin_document_upload(self):
        return _DocumentUpload(self, self.new_temp(".pdf-upload"))

    def consume_uploaded_document(self, upload, name):
        """Consume an owned HTTP upload; callers cannot supply a digest or source path."""
        return self._call(self._consume_uploaded_document, upload, name)

    def _consume_uploaded_document(self, upload, name):
        if (type(upload) is not _DocumentUpload or upload.backend is not self or
                not upload.sealed or not upload.stream.closed or upload.consumed):
            raise ApiError("Invalid or unfinished document upload")
        if (upload.path.parent.resolve() != self.root / "tmp" or upload.path.is_symlink() or
                not upload.path.is_file() or upload.path.stat().st_size != upload.size):
            raise ApiError("Invalid temporary document upload")
        upload.consumed = True
        try:
            return self._store_document(upload.path, name, upload.hasher.hexdigest(), consume=True)
        finally:
            try:
                upload.cleanup()
            except PermissionError:
                self.deferred_cleanup.append(upload.path)

    def _row(self, document_id):
        valid_id(document_id)
        row = self.db.execute("SELECT * FROM documents WHERE id=?", (document_id,)).fetchone()
        if row is None:
            raise ApiError("Document not found", 404)
        return row

    @staticmethod
    def _summary(row):
        try:
            stat = Path(row["source_path"]).stat() if row["source_path"] else None
        except OSError:
            stat = None
        return {"id": row["id"], "name": row["name"], "pageCount": row["page_count"],
                "updatedAt": row["updated_at"], "sourcePath": row["source_path"],
                "notesPath": str(notes_path(row["source_path"])) if row["source_path"] else None,
                "storage": "sidecar", "needsRelink": not bool(row["source_path"]),
                "lastOpenedAt": row["last_opened_at"], "cardDisplayVersion": row["card_display_version"],
                "coverRevision": f"{stat.st_size}.{stat.st_mtime_ns}" if stat else None,
                "missing": stat is None or not stat_module.S_ISREG(stat.st_mode)}

    def cover(self, document_id):
        return self._call(self._cover, document_id)

    def _cover(self, document_id):
        row = self._row(document_id)
        if not row["source_path"]:
            raise ApiError("Document not found", 404)
        # A home-page preview must not visit a book, hydrate its notes or evict
        # an open reader's native document handle.
        with self.fitz.open(row["source_path"]) as doc:
            page = doc.load_page(0)
            scale = 128 / max(1, page.rect.width, page.rect.height)
            return page.get_pixmap(matrix=self.fitz.Matrix(scale, scale), alpha=False, annots=False).tobytes("png")

    def list_documents(self):
        rows, last_id = self._call(self._recent_rows)
        # Checking a disconnected volume can stall stat() for seconds. Never
        # hold the single render executor while resolving recent file paths.
        return {"documents": [self._summary(row) for row in rows], "lastDocumentId": last_id}

    def preferences(self):
        return self._call(self._preferences)

    def _preferences(self):
        values = dict(self.db.execute("SELECT key, value FROM settings WHERE key IN ('outlinePinned', 'outlineWidth', 'theme', 'colors', 'defaultColor', 'translationLanguages', 'autoSelectionPopup', 'hideAnnotationPopup', 'alignmentSnap', 'uiLanguage', 'externalLinksEnabled', 'externalLinkBrowser', 'anonymousMode')"))
        try:
            width = int(values.get("outlineWidth", self.DEFAULT_OUTLINE_WIDTH))
        except (TypeError, ValueError):
            width = self.DEFAULT_OUTLINE_WIDTH
        try:
            colors = self._normalize_colors(json.loads(values.get("colors", "null")))
        except (ValueError, TypeError):
            colors = list(self.DEFAULT_COLORS)
        default = values.get("defaultColor", "").lower()
        if default not in colors:
            default = colors[0]
        language = values.get("uiLanguage")
        preferences = {"uiLanguage": language if language in ("en", "ja", "ko") else "zh-CN",
                       "externalLinksEnabled": values.get("externalLinksEnabled") != "false",
                       "externalLinkBrowser": values.get("externalLinkBrowser") if values.get("externalLinkBrowser") in BROWSERS else "system",
                       "anonymousMode": values.get("anonymousMode") == "true",
                       "autoSelectionPopup": values.get("autoSelectionPopup") != "false",
                       "alignmentSnap": values.get("alignmentSnap") == "true",
                       "hideAnnotationPopup": values.get("hideAnnotationPopup") == "true",
                "outlinePinned": values.get("outlinePinned") == "true",
                "outlineWidth": width if width in self.OUTLINE_WIDTHS else self.DEFAULT_OUTLINE_WIDTH,
                "theme": values.get("theme") if values.get("theme") in ("white", "warm") else "white",
                "colors": colors, "defaultColor": default}
        if "translationLanguages" in values:
            try:
                pair = json.loads(values["translationLanguages"])
                if self._valid_language_pair(pair):
                    preferences["translationLanguages"] = pair
            except ValueError:
                pass
        return preferences

    @staticmethod
    def _valid_language_pair(pair):
        return (isinstance(pair, list) and len(pair) == 2 and
                all(isinstance(lang, str) and re.fullmatch(r"[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8}){0,3}", lang)
                    for lang in pair) and pair[0].lower() != pair[1].lower())

    @staticmethod
    def _normalize_colors(colors):
        if (not isinstance(colors, list) or not 1 <= len(colors) <= 8 or
                any(not isinstance(color, str) or not re.fullmatch(r"#[0-9a-fA-F]{6}", color)
                    for color in colors)):
            raise ValueError("Invalid palette")
        return [color.lower() for color in colors]

    def save_preferences(self, data):
        return self._call(self._save_preferences, data)

    def _save_preferences(self, data):
        boolean_keys = {"outlinePinned", "autoSelectionPopup", "hideAnnotationPopup", "alignmentSnap", "externalLinksEnabled", "anonymousMode"}
        if (not isinstance(data, dict) or not data or set(data) - boolean_keys - {"outlineWidth", "theme", "colors", "defaultColor", "translationLanguages", "uiLanguage", "externalLinkBrowser"}
                or ("uiLanguage" in data and data["uiLanguage"] not in ("zh-CN", "en", "ja", "ko"))
                or ("externalLinkBrowser" in data and data["externalLinkBrowser"] not in BROWSERS)
                or ("translationLanguages" in data and not self._valid_language_pair(data["translationLanguages"]))
                or any(type(data[key]) is not bool for key in boolean_keys if key in data)
                or ("theme" in data and data["theme"] not in ("white", "warm"))):
            raise ApiError("Invalid preferences")
        data = dict(data)
        if "outlineWidth" in data:
            width = data["outlineWidth"]
            if type(width) is not int or width not in self.OUTLINE_WIDTHS:
                raise ApiError("Invalid outline width")
        current = self._preferences()
        if "colors" in data:
            try:
                data["colors"] = self._normalize_colors(data["colors"])
            except ValueError:
                raise ApiError("Invalid preferences")
        colors = data.get("colors", current["colors"])
        if "defaultColor" in data:
            default = data["defaultColor"]
            if not isinstance(default, str) or default.lower() not in colors:
                raise ApiError("Invalid preferences")
            data["defaultColor"] = default.lower()
        elif "colors" in data:
            data["defaultColor"] = current["defaultColor"] if current["defaultColor"] in colors else colors[0]
        with self.db:
            for key, value in data.items():
                self.db.execute("INSERT OR REPLACE INTO settings VALUES (?,?)",
                                (key, ("true" if value else "false") if key in boolean_keys
                                 else json.dumps(value) if key in ("colors", "translationLanguages") else value))
        return self._preferences()

    def search_page_count(self, document_id):
        return self._call(lambda: self._row(document_id)["page_count"])

    def search_page(self, document_id, index, query, _cancel_check=None, case_sensitive=False, whole_word=False, *, for_annotation=False):
        return self._call(self._search_page, document_id, index, query, case_sensitive, whole_word, for_annotation, _cancel_check=_cancel_check)

    def _search_page(self, document_id, index, query, case_sensitive=False, whole_word=False, for_annotation=False):
        page = self._page(document_id, index)
        from search_text import search_page
        return search_page(page, query, case_sensitive, whole_word, self.fitz,
                           across_blocks=for_annotation or not (case_sensitive or whole_word))

    def _recent_rows(self):
        rows = [dict(row) for row in self.db.execute(
            "SELECT id,name,page_count,updated_at,source_path,last_opened_at,card_display_version "
            "FROM documents WHERE recent_hidden=0 ORDER BY last_opened_at IS NULL, last_opened_at DESC, id")]
        last = self.db.execute("SELECT id FROM documents JOIN settings ON documents.id=settings.value "
                               "WHERE key='lastDocumentId' AND recent_hidden=0").fetchone()
        return rows, last[0] if last else next((r["id"] for r in rows if r["last_opened_at"]), None)

    def remove_from_recent(self, document_id):
        return self._call(self._remove_from_recent, document_id)

    def _remove_from_recent(self, document_id):
        valid_id(document_id)
        with self.db:
            changed = self.db.execute("UPDATE documents SET recent_hidden=1 WHERE id=?", (document_id,))
            if not changed.rowcount:
                raise ApiError("Document not found", 404)
        return {"ok": True}

    def document(self, document_id):
        return self._call(self._document, document_id)

    def bookx_geometry(self, document_id):
        return self._call(self._bookx_geometry, document_id)

    def _bookx_geometry(self, document_id):
        document = self._open(document_id)
        result = []
        for index in range(document.page_count):
            page = document.load_page(index)
            result.append({"width": page.rect.width, "height": page.rect.height,
                           "rotation": page.rotation, "cropbox": list(page.cropbox),
                           "rotationMatrix": list(page.rotation_matrix)})
            del page
        return result

    def _document(self, document_id, *, opened=False):
        row = self._row(document_id)
        result = self._summary(row)
        if row["source_path"]:
            self._check_source(row)
            data = self._read_notes(row)
        else:
            # Old centralized records remain intact until the user locates the PDF.
            data = {"annotations": json.loads(row["annotations"]), "revision": row["revision"],
                    "updatedAt": row["updated_at"], "notesVersion": 0}
        data.setdefault("aiHistory", empty_ai_history())
        result.update(pages=json.loads(row["geometry"]), viewState=json.loads(row["view_state"]) if row["view_state"] else None, **data)
        if opened and row["recent_hidden"]:
            if self.open_progress:
                result["revealOnVisit"] = True
            else:
                with self.db:
                    self.db.execute("UPDATE documents SET recent_hidden=0 WHERE id=?", (document_id,))
        return result

    def visit(self, document_id, card_display_version=None, reopened=False):
        return self._call(self._visit, document_id, card_display_version, reopened)

    def _visit(self, document_id, card_display_version, reopened):
        if type(reopened) is not bool:
            raise ApiError("Invalid reopen flag")
        if card_display_version is not None and (type(card_display_version) is not int
                                                 or card_display_version != CARD_DISPLAY_VERSION):
            raise ApiError("Unsupported card display version")
        valid_id(document_id)
        now = timestamp()
        with self.db:
            self.db.execute("UPDATE documents SET last_opened_at=?, recent_hidden=CASE WHEN ? THEN 0 ELSE recent_hidden END "
                            "WHERE id=?", (now, reopened, document_id))
            current_version = self._row(document_id)["card_display_version"]
            if card_display_version is not None and card_display_version > current_version:
                self.db.execute("UPDATE documents SET card_display_version=? WHERE id=?",
                                (card_display_version, document_id))
                current_version = card_display_version
            self.db.execute("INSERT OR REPLACE INTO settings VALUES ('lastDocumentId',?)", (document_id,))
        return {"lastOpenedAt": now, "cardDisplayVersion": current_version}

    def card_width_checks(self, document_id, entries):
        return self._call(self._card_width_checks, document_id, entries)

    def _card_width_checks(self, document_id, entries):
        self._row(document_id)
        if not isinstance(entries, dict) or len(entries) > 256:
            raise ApiError("Invalid width checks")
        for key, width in entries.items():
            if (not isinstance(key, str) or not re.fullmatch(r"[a-f0-9]{64}", key)
                    or type(width) not in (int, float) or not 0 <= width <= 100000):
                raise ApiError("Invalid width check")
        # This local cache contains hashes and widths, never the text of a card.
        with self.db:
            self.db.execute("""CREATE TABLE IF NOT EXISTS card_width_checks (
                document_id TEXT NOT NULL, signature TEXT NOT NULL, width REAL NOT NULL,
                PRIMARY KEY(document_id,signature))""")
            self.db.execute("INSERT OR IGNORE INTO card_width_checks VALUES (?,?,?)",
                            (document_id, "", int(time.time() * 1000)))
            if entries:
                self.db.executemany("INSERT OR IGNORE INTO card_width_checks VALUES (?,?,?)",
                                    ((document_id, key, width) for key, width in entries.items()))
                return {"ok": True}
            cached = dict(self.db.execute("SELECT signature,width FROM card_width_checks WHERE document_id=?",
                                          (document_id,)))
        return {"openedAt": cached.pop(""), "entries": cached}

    def save_view(self, document_id, view):
        return self._call(self._save_view, document_id, view)

    def _save_view(self, document_id, view):
        row = self._row(document_id)
        required = {"pageIndex", "offsetY", "offsetX", "canvasScale", "outlineExpanded"}
        if not isinstance(view, dict) or not required <= set(view) or set(view) - required - {"readingMode", "coverSingle", "hiddenAiScopes", "pastAiScopes", "translation", "cleanReading", "cleanColumns", "cleanTight", "cleanReturnView", "showConnectors", "highlightDefaults", "minimap", "layoutReference"}:
            raise ApiError("Invalid viewState")
        if "cleanColumns" in view and (type(view["cleanColumns"]) is not int or not 1 <= view["cleanColumns"] <= 16):
            raise ApiError("Invalid clean reading column count")
        if "cleanReturnView" in view:
            prior = view["cleanReturnView"]
            if (not view.get("cleanReading") or "cleanColumns" not in view or not isinstance(prior, dict)
                    or set(prior) != {"canvasScale", "offsetX"} or any(type(v) not in (int, float) for v in prior.values())
                    or not VIEW_CANVAS_SCALE_RANGE[0] <= prior["canvasScale"] <= VIEW_CANVAS_SCALE_RANGE[1]
                    or not 0 <= prior["offsetX"] <= 10000):
                raise ApiError("Invalid reading view before page grid")
        if "layoutReference" in view:
            reference = view["layoutReference"]
            if (not isinstance(reference, dict) or set(reference) != {"paperWidth", "minimapPageWidth"}
                    or any(type(n) not in (int, float) or not 64 <= n <= 4096 for n in reference.values())):
                raise ApiError("Invalid layout reference")
        if "highlightDefaults" in view:
            appearance = view["highlightDefaults"]
            if (not isinstance(appearance, dict) or set(appearance) != {"style", "color"}
                    or appearance["style"] not in HIGHLIGHT_STYLES or not isinstance(appearance["color"], str)
                    or not re.fullmatch(r"#[0-9a-fA-F]{6}", appearance["color"])):
                raise ApiError("Invalid default highlight appearance")
            view = dict(view, highlightDefaults={"style": appearance["style"], "color": appearance["color"].lower()})
        if "minimap" in view:
            panel = view["minimap"]
            if (not isinstance(panel, dict) or set(panel) != {"visible", "side", "pinned", "widthRatio"}
                    or type(panel["visible"]) is not bool or type(panel["pinned"]) is not bool
                    or panel["side"] not in ("left", "right") or type(panel["widthRatio"]) not in (int, float)
                    or not 1 / 24 <= panel["widthRatio"] <= 1 / 3):
                raise ApiError("Invalid minimap preference")
        # Complete views written by older API 13 clients omit newer preferences.
        if row["view_state"]:
            previous = json.loads(row["view_state"])
            view = {**{k: previous[k] for k in ("highlightDefaults", "minimap", "layoutReference") if k in previous}, **view}
        if any(type(view[key]) is not bool for key in ("cleanReading", "cleanTight", "showConnectors") if key in view):
            raise ApiError("Invalid annotation visibility")
        if "translation" in view:
            selection = view["translation"]
            if (not isinstance(selection, dict) or set(selection) - {"mode", "revision", "sideColumnRatio", "languages"}
                    or selection.get("mode") not in ("overlay", "peek", "side")
                    or not isinstance(selection.get("revision"), str)
                    or not re.fullmatch("[a-f0-9]{32}", selection["revision"])):
                raise ApiError("Invalid translation view")
            if "languages" in selection and not self._valid_language_pair(selection["languages"]):
                raise ApiError("Invalid translation language pair")
            ratio = selection.get("sideColumnRatio", .5)
            if type(ratio) not in (int, float) or not .05 <= ratio <= 1:
                raise ApiError("Invalid translation column width")
        hidden = view.get("hiddenAiScopes", [])
        if not isinstance(hidden, list) or len(hidden) > 240 or any(not isinstance(item, str) or len(item) > 128 for item in hidden):
            raise ApiError("Invalid hidden AI scopes")
        frames = view.get("pastAiScopes", [])
        if not isinstance(frames, list) or len(frames) > 10000:
            raise ApiError("Invalid completed AI scopes")
        for frame in frames:
            if not isinstance(frame, dict) or set(frame) != {"id","scope"} or not isinstance(frame["id"], str) or len(frame["id"]) > 128:
                raise ApiError("Invalid completed AI scope")
            validate_ai_scope(frame["scope"], row["page_count"])
        if view.get("readingMode", "single") not in ("single", "double") or type(view.get("coverSingle", False)) is not bool:
            raise ApiError("Invalid viewState reading mode")
        page = view["pageIndex"]
        if type(page) is not int or not 0 <= page < row["page_count"]:
            raise ApiError("Invalid viewState pageIndex")
        for key in ("offsetY", "offsetX", "canvasScale"):
            value = view[key]
            if type(value) not in (int, float) or not math.isfinite(value) or abs(value) > 10000:
                raise ApiError("Invalid viewState " + key)
        if view["offsetX"] < 0:
            raise ApiError("Invalid viewState offsetX")
        # A fitted slot can devote at most 1/(8*N) of the available width to each gutter.
        grid = view.get("cleanReading") and view.get("cleanColumns") and (view.get("translation") or {}).get("mode") != "side"
        maximum = VIEW_CANVAS_SCALE_RANGE[1]
        if grid:
            columns = view["cleanColumns"]
            gutters = 0 if view.get("cleanTight") else (columns - 1) / (8 * columns)
            maximum = 12 * columns / ((columns + 2) * (1 - gutters))
            # Older versions could save up to 8 even for a one-column grid.
            maximum = max(maximum + 1e-8, VIEW_CANVAS_SCALE_RANGE[1])
        if not VIEW_CANVAS_SCALE_RANGE[0] <= view["canvasScale"] <= maximum:
            raise ApiError("Invalid viewState canvasScale")
        expanded = view["outlineExpanded"]
        if not isinstance(expanded, list) or len(expanded) > 10000 or any(not isinstance(x, str) or len(x) > 1024 for x in expanded):
            raise ApiError("Invalid viewState outlineExpanded")
        with self.db:
            self.db.execute("UPDATE documents SET view_state=? WHERE id=?", (json.dumps(view, allow_nan=False), document_id))
        return {"viewState": view}

    def _source(self, row):
        return Path(row["source_path"]) if row["source_path"] else self.root / "documents" / (row["id"] + ".pdf")

    def _check_source(self, row):
        path = self._source(row)
        if not path.is_file():
            raise ApiError("找不到这份 PDF，请从新位置重新打开 PDF 和依附批注。", 404)
        if row["source_path"]:
            stat = path.stat()
            if (stat.st_size, stat.st_mtime_ns) != (row["source_size"], row["source_mtime_ns"]):
                if digest_file(path, self.open_progress) != row["fingerprint"]:
                    raise ApiError("PDF 文件已被替换，原批注不会写入不同的文件。请重新打开并核对。", 409)
                with self.db:
                    self.db.execute("UPDATE documents SET source_size=?,source_mtime_ns=? WHERE id=?",
                                    (stat.st_size, stat.st_mtime_ns, row["id"]))
        return path

    def _empty_notes(self, row):
        return {"annotations": [], "revision": 0, "updatedAt": row["updated_at"], "notesVersion": 0}

    def _validate_package_metadata(self, data, page_count):
        version = data["version"]
        self._validate_annotations(data.get("annotations"), page_count, require_assets=False,
                                   allow_notes_overflow=version >= 3, allow_text=version >= 4,
                                   allow_import_source=version >= 5, allow_erasures=version >= 6,
                                   allow_ink_only=version >= 7, allow_card_links=version >= 8,
                                   allow_position_links=version >= 9,
                                   allow_card_layout_version=version >= 10, allow_ai=version >= 11, allow_v12=version >= 12, allow_v13=version >= 13, allow_v15=version >= 15, allow_v16=version >= 16, allow_v17=version >= 17, allow_image_link=version >= 18)
        return self._payload_history(data, page_count, version, require_assets=False)

    def _read_notes(self, row):
        if self.open_progress:
            self.open_progress("notes")
        path = notes_path(self._source(row))
        if not path.exists():
            if row["sidecar_ready"]:
                raise ApiError("PDF 旁的依附批注文件已移动或删除，请找回它后重试；不会用空笔记覆盖。", 409)
            return self._empty_notes(row)
        with read_package(path, row["fingerprint"], row["page_count"]) as (data, archive):
            history = self._validate_package_metadata(data, row["page_count"])
            entries = set(archive.namelist())
            for asset_id, suffix in self._package_assets(data["annotations"], history).items():
                entry = "assets/" + asset_id + suffix
                if entry not in entries:
                    raise ApiError("依附批注缺少引用的图片，原文件已保留。")
                cached = self.root / "assets" / (asset_id + suffix)
                if cached.is_file() and digest_file(cached) == asset_id:
                    continue
                staged = self.new_temp(suffix)
                try:
                    with archive.open(entry) as source, open(staged, "wb") as destination:
                        shutil.copyfileobj(source, destination, 1024 * 1024)
                    if digest_file(staged) != asset_id:
                        raise ApiError("依附批注中的图片校验失败。")
                    if self._restore_asset(staged) != asset_id:
                        raise ApiError("依附批注包含不受支持的图片。")
                finally:
                    staged.unlink(missing_ok=True)
            result = {key: data[key] for key in ("annotations", "revision", "updatedAt")}
            result["aiHistory"] = history
            result["notesVersion"] = data["version"]
        # Index metadata is disposable; annotations are read only from the package.
        with self.db:
            self.db.execute("UPDATE documents SET sidecar_ready=1,revision=?,updated_at=? WHERE id=?",
                            (result["revision"], result["updatedAt"], row["id"]))
        return result

    def _write_notes(self, row, annotations, revision, updated, version=SIDECAR_VERSION, ai_history=None):
        data = {"format": "pdf-noter-sidecar", "version": version,
                "pdf": {"sha256": row["fingerprint"], "pageCount": row["page_count"]},
                "revision": revision, "updatedAt": updated, "annotations": annotations}
        if ai_history and (ai_history["batches"] or ai_history.get("audit")):
            data["aiHistory"] = ai_history
        assets = {key: self.asset_path(key, suffix) for key, suffix in self._package_assets(annotations, ai_history).items()}
        write_package(notes_path(self._source(row)), data, assets)

    def _new_path_id(self, source):
        key = hashlib.sha256(("path:" + os.path.normcase(str(source))).encode("utf-8")).hexdigest()
        if self.db.execute("SELECT 1 FROM documents WHERE id=?", (key,)).fetchone():
            key = os.urandom(32).hex()
        return key

    def open_document(self, path, legacy_id=None, check_moves=False):
        return self._call(self._open_document, path, legacy_id, True, check_moves)

    def _open_document(self, path, legacy_id=None, migrate_legacy=True, check_moves=False):
        if not isinstance(path, str) or not Path(path).is_absolute():
            raise ApiError("请选择 PDF 或输入它的完整本地路径。")
        source = Path(path).resolve()
        if not source.is_file() or source.suffix.lower() != ".pdf":
            raise ApiError("找不到指定的 PDF 文件。", 404)
        initial = source.stat()
        fingerprint = digest_file(source, self.open_progress)
        row = self.db.execute("SELECT * FROM documents WHERE source_path=? COLLATE NOCASE", (str(source),)).fetchone()
        physical = document_files.physical_key(source)
        if not row and not legacy_id and migrate_legacy:
            missing = [r for r in self.db.execute("SELECT * FROM documents WHERE fingerprint=? AND source_path IS NOT NULL",(fingerprint,))
                       if not Path(r["source_path"]).exists()]
            proven = [r for r in missing if physical and r["physical_key"] == physical]
            if len(proven) == 1:
                legacy_id = proven[0]["id"]
            elif missing and check_moves:
                return {"relocationCandidates":[self._summary(r) for r in missing]}
        path_id = self._new_path_id(source) if row is None else row["id"]
        legacy = self._row(legacy_id) if legacy_id else (self.db.execute(
            "SELECT * FROM documents WHERE id=? AND source_path IS NULL", (fingerprint,)).fetchone() if migrate_legacy else None)
        if legacy is not None:
            expected = legacy["fingerprint"] or legacy["id"]
            if fingerprint != expected:
                raise ApiError("所选 PDF 与这份旧笔记不匹配，请选择原来的 PDF。", 409)
            if row is not None and row["id"] != legacy["id"]:
                raise ApiError("这个位置已有独立的笔记记录，未覆盖任何批注。", 409)
            if legacy["source_path"] and Path(legacy["source_path"]) != source:
                if Path(legacy["source_path"]).is_file():
                    raise ApiError("The indexed original still exists; it cannot be relocated", 409)
                candidate = dict(legacy)
                candidate["source_path"] = str(source)
                # A known sidecar must accompany the PDF; never recreate it implicitly.
                old_sidecar = notes_path(legacy["source_path"])
                new_sidecar = notes_path(source)
                if old_sidecar.exists() and not new_sidecar.exists():
                    raise ApiError("The existing sidecar must accompany the relocated PDF", 409)
                if old_sidecar.exists() and new_sidecar.exists():
                    with read_package(old_sidecar, fingerprint, legacy["page_count"]) as (old, _):
                        with read_package(new_sidecar, fingerprint, legacy["page_count"]) as (new, _):
                            if old != new:
                                raise ApiError("The old and new sidecars conflict", 409)
                old_db = document_files.members(Path(legacy["source_path"]))[2]
                if old_db.exists() and not document_files.members(source)[2].exists():
                    raise ApiError("请同时重命名或移动 PDF 旁的 .translations.db 译本库。",409)
                self._read_notes(candidate)
                stat = source.stat()
                with self.db:
                    self.db.execute("UPDATE documents SET source_path=?,source_size=?,source_mtime_ns=?,sidecar_ready=?,name=? WHERE id=?",
                                    (str(source), stat.st_size, stat.st_mtime_ns, int(new_sidecar.exists()), source.name, legacy["id"]))
                    self.db.execute("UPDATE documents SET physical_key=? WHERE id=?", (physical,legacy["id"]))
                self._evict_document(legacy["id"])
                return self._document(legacy["id"], opened=True)
            if legacy["source_path"]:
                # Relocating an indexed file must use its sidecar, never a stale SQL snapshot.
                candidate = dict(legacy)
                if not notes_path(self._source(legacy)).exists() and notes_path(source).exists():
                    candidate["source_path"] = str(source)
                old_data = self._read_notes(candidate)
            else:
                old_data = {"annotations": json.loads(legacy["annotations"]), "revision": legacy["revision"],
                            "updatedAt": legacy["updated_at"]}
            self._validate_annotations(old_data["annotations"], legacy["page_count"],
                                       allow_text=old_data.get("notesVersion", 0) >= 4,
                                       allow_import_source=old_data.get("notesVersion", 0) >= 5,
                                       allow_erasures=old_data.get("notesVersion", 0) >= 6,
                                       allow_ink_only=old_data.get("notesVersion", 0) >= 7,
                                       allow_card_links=old_data.get("notesVersion", 0) >= 8,
                                       allow_position_links=old_data.get("notesVersion", 0) >= 9,
                                       allow_card_layout_version=old_data.get("notesVersion", 0) >= 10,
                                       allow_ai=old_data.get("notesVersion", 0) >= 11,
                                       allow_v12=old_data.get("notesVersion", 0) >= 12,
                                       allow_v13=old_data.get("notesVersion", 0) >= 13, allow_v15=old_data.get("notesVersion", 0) >= 15, allow_v16=old_data.get("notesVersion", 0) >= 16, allow_v17=old_data.get("notesVersion", 0) >= 17, allow_image_link=old_data.get("notesVersion", 0) >= 18)
            candidate = dict(legacy)
            candidate.update(source_path=str(source), fingerprint=fingerprint, sidecar_ready=0)
            with locked(notes_path(source)):
                if notes_path(source).exists():
                    with read_package(notes_path(source), fingerprint, legacy["page_count"]) as (existing, archive):
                        if (existing.get("annotations") != old_data["annotations"] or
                                existing.get("aiHistory", empty_ai_history()) != old_data.get("aiHistory", empty_ai_history())):
                            raise ApiError("PDF 旁已有不同的批注；已保留两份内容，请先核对，未自动覆盖。", 409)
                elif old_data["annotations"] or old_data["revision"]:
                    self._write_notes(candidate, old_data["annotations"], old_data["revision"], old_data["updatedAt"],
                                      version=old_data.get("notesVersion", 1) or 1, ai_history=old_data.get("aiHistory"))
            stat = source.stat()
            with self.db:
                self.db.execute("UPDATE documents SET source_path=?,fingerprint=?,source_size=?,source_mtime_ns=?,sidecar_ready=?,name=? WHERE id=?",
                                (str(source), fingerprint, stat.st_size, stat.st_mtime_ns, int(notes_path(source).exists()),
                                 legacy["name"] if source == self.root / "documents" / (legacy["id"] + ".pdf") else source.name, legacy["id"]))
            self._evict_document(legacy["id"])
            return self._document(legacy["id"], opened=True)
        if row is not None:
            if row["fingerprint"] != fingerprint:
                raise ApiError("此路径的 PDF 已被替换，原记录和批注已保留。", 409)
            if row["physical_key"] != physical or row["source_path"] != str(source):
                with self.db:
                    self.db.execute("UPDATE documents SET physical_key=?,name=?,source_path=? WHERE id=?", (physical,source.name,str(source),row["id"]))
            return self._document(row["id"], opened=True)
        geometry = self._geometry(source)
        candidate = {"id": path_id, "source_path": str(source), "fingerprint": fingerprint,
                     "page_count": len(geometry), "sidecar_ready": 0, "updated_at": timestamp()}
        # Validate an existing attachment before adding this PDF to recent files.
        notes = self._read_notes(candidate)
        stat = source.stat()
        if (stat.st_size, stat.st_mtime_ns) != (initial.st_size, initial.st_mtime_ns):
            raise ApiError("加载期间 PDF 已变更，请重新打开。", 409)
        # Do not publish a recent entry until the client actually accepts this
        # tab. It can still cancel while transferring data or preparing notes.
        pending = self.open_progress is not None
        with self.db:
            self.db.execute("INSERT INTO documents (id,name,page_count,geometry,annotations,revision,updated_at,source_path,fingerprint,sidecar_ready,source_size,source_mtime_ns,physical_key,recent_hidden) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                            (path_id, source.name, len(geometry), json.dumps(geometry), "[]", notes["revision"], notes["updatedAt"],
                             str(source), fingerprint, int(bool(notes["notesVersion"])), stat.st_size, stat.st_mtime_ns, physical, int(pending)))
        if pending:
            notes["revealOnVisit"] = True
        notes.setdefault("aiHistory", empty_ai_history())
        return dict(self._summary(self._row(path_id)), pages=geometry, viewState=None, **notes)

    def _evict_document(self, document_id):
        for key in [key for key in self.pages if key[0] == document_id]:
            del self.pages[key]
        for key in [key for key in self.tiles if key[0] == document_id]:
            _, cost = self.tiles.pop(key)
            self.tile_bytes -= cost
        document = self.documents.pop(document_id, None)
        if document is not None:
            document.close()

    def add_document(self, path, name):
        return self._call(self._add_document, Path(path), name)

    def _add_document(self, path, name):
        # This public path import is deliberately read-only, including files in tmp.
        return self._store_document(path, name, digest_file(path), consume=False)

    def _store_document(self, path, name, document_id, consume):
        existing = self.db.execute("SELECT id FROM documents WHERE id=?", (document_id,)).fetchone()
        if existing:
            return self._document(document_id, opened=True)
        name = str(name or "Untitled.pdf").replace("\\", "/").split("/")[-1][:240]
        geometry = self._geometry(path)
        destination = self.root / "documents" / (document_id + ".pdf")
        # Compatibility uploads and the generated demo also use adjacent notes.
        # The production Open action calls open_document and never copies a PDF.
        staged = path if consume else self.new_temp(".pdf")
        try:
            if not consume:
                shutil.copyfile(str(path), str(staged))
            os.replace(str(staged), str(destination))
            stat = destination.stat()
            with self.db:
                self.db.execute("INSERT INTO documents (id,name,page_count,geometry,annotations,revision,updated_at,source_path,fingerprint,source_size,source_mtime_ns) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
                                (document_id, name, len(geometry), json.dumps(geometry), "[]", 0, timestamp(),
                                 str(destination), document_id, stat.st_size, stat.st_mtime_ns))
        finally:
            staged.unlink(missing_ok=True)
        return self._document(document_id)

    def _geometry(self, path):
        document = None
        try:
            if self.open_progress:
                self.open_progress("parse")
            document = self.fitz.open(str(path), filetype="pdf")
            if not document.is_pdf or document.needs_pass or document.page_count < 1:
                raise ApiError("Use an unencrypted PDF containing at least one page")
            if document.page_count > 100000:
                raise ApiError("PDF has too many pages")
            geometry = []
            for index in range(document.page_count):
                page = document.load_page(index)
                rect = page.rect
                if not all(math.isfinite(v) and v > 0 for v in (rect.width, rect.height)):
                    raise ApiError("PDF contains an invalid page size")
                geometry.append({"width": rect.width, "height": rect.height, "rotation": page.rotation})
                if self.open_progress:
                    self.open_progress("pages", index + 1, document.page_count)
            del page
            if self.open_progress:
                self.open_progress("outline")
                self.open_outline = outline_items(document, len(geometry), self.fitz)
        except ApiError:
            raise
        except Exception:
            raise ApiError("Could not read this PDF")
        finally:
            if document is not None:
                document.close()
        return geometry

    def _open(self, document_id):
        path = self._check_source(self._row(document_id))
        return self._cached_document(document_id, path)

    def _cached_document(self, key, path):
        if key in self.documents:
            self.documents.move_to_end(key)
            return self.documents[key]
        document = self.fitz.open(str(path))
        self.documents[key] = document
        while len(self.documents) > self.DOCUMENT_LIMIT:
            old_id, old_doc = self.documents.popitem(last=False)
            for key in [key for key in self.pages if key[0] == old_id]:
                del self.pages[key]
            old_doc.close()
        return document

    def _page(self, document_id, index):
        # A translation resource is issued internally by TranslationJobs.open_variant.
        # Both surfaces share the same document, page and tile budgets.
        source_id = document_id[0] if isinstance(document_id, tuple) else document_id
        row = self._row(source_id)
        path = self._check_source(row)
        if isinstance(document_id, tuple):
            path = document_id[2]
        if type(index) is not int or not 0 <= index < row["page_count"]:
            raise ApiError("Page index is outside this document")
        key = (document_id, index)
        if key in self.pages:
            self.pages.move_to_end(key)
            return self.pages[key]
        page = self._cached_document(document_id, path).load_page(index)
        self.pages[key] = page
        while len(self.pages) > self.PAGE_LIMIT:
            self.pages.popitem(last=False)
        return page

    def outline(self, document_id):
        return self._call(self._outline, document_id)

    def _outline(self, document_id):
        row = self._row(document_id)
        return {"items": outline_items(self._open(document_id), row["page_count"], self.fitz)}

    def text(self, document_id, index, _cancel_check=None):
        return self._call(self._text, document_id, index, _cancel_check=_cancel_check)

    def links(self, document_id, index, _cancel_check=None):
        return self._call(self._links, document_id, index, _cancel_check=_cancel_check)

    def _links(self, document_id, index):
        return {"links": page_links(self._page(document_id, index), self.fitz)}

    def _text(self, document_id, index):
        page = self._page(document_id, index)
        bounds = page.rect
        directions = {}
        lines = {}
        matrix = page.rotation_matrix
        flags = self.fitz.TEXTFLAGS_WORDS & ~self.fitz.TEXT_PRESERVE_IMAGES
        text_page = page.get_textpage(flags=flags)
        native_words = page.get_text("words", sort=True, textpage=text_page)
        # Bound extra glyph dictionaries on unusually dense pages. Both
        # representations reuse the text page and omit embedded images.
        precise = len(native_words) <= 50_000 and sum(len(w[4]) for w in native_words) <= 200_000
        kind = "rawdict" if precise else "dict"
        for block in page.get_text(kind, flags=flags, textpage=text_page)["blocks"]:
            block_index = block["number"]
            for line_index, line in enumerate(block.get("lines", [])):
                dx, dy = line.get("dir", (1, 0))
                directions[(block_index, line_index)] = [dx * matrix.a + dy * matrix.c, dx * matrix.b + dy * matrix.d]
                lines[(block_index, line_index)] = line
        words = []
        from text_geometry import mark_rects, word_text_metrics
        metrics = word_text_metrics(native_words, lines) if precise else {}
        marks = mark_rects(self.fitz, page, native_words)
        for index, word in enumerate(native_words):
            rect = self.fitz.Rect(word[:4]) * page.rotation_matrix
            words.append({"text": word[4], "rect": [rect.x0 / bounds.width, rect.y0 / bounds.height,
                          rect.width / bounds.width, rect.height / bounds.height],
                          "block": word[5], "line": word[6], "word": word[7],
                          "direction": directions.get((word[5], word[6]), [1, 0])})
            if index in marks:
                words[-1]["markRect"] = marks[index]
            if index in metrics:
                words[-1].update(metrics[index])
            # Baseline is a point on the source text line, independent of which
            # selected characters have descenders. Ambiguous spans fall back.
            spans = lines.get((word[5], word[6]), {}).get("spans", [])
            candidates = []
            for span in spans:
                box, origin, font_size = span.get("bbox"), span.get("origin"), span.get("size")
                if not box or not origin or not isinstance(font_size, (int, float)) or not math.isfinite(font_size) or font_size <= 0:
                    continue
                overlap = min(box[2], word[2]) - max(box[0], word[0])
                overlap_y = min(box[3], word[3]) - max(box[1], word[1])
                if overlap > 0 and overlap_y > 0:
                    candidates.append((origin, font_size))
            if len(candidates) == 1:
                origin, font_size = candidates[0]
                baseline = self.fitz.Point(origin) * matrix
                if math.isfinite(baseline.x) and math.isfinite(baseline.y):
                    words[-1]["baseline"] = [baseline.x / bounds.width, baseline.y / bounds.height]
                    words[-1]["fontSize"] = font_size
        return {"words": words, "width": bounds.width, "height": bounds.height}

    def tile(self, document_id, index, scale, x, y, width, height, _cancel_check=None):
        return self._call(self._tile, document_id, index, scale, x, y, width, height,
                          _cancel_check=_cancel_check)

    def _tile(self, document_id, index, scale, x, y, width, height):
        values = (scale, x, y, width, height)
        if not all(isinstance(v, (float, int)) and math.isfinite(v) for v in values):
            raise ApiError("Tile coordinates must be finite numbers")
        if not 0.05 <= scale <= 8 or width <= 0 or height <= 0 or x < 0 or y < 0:
            raise ApiError("Invalid tile size, position or scale (allowed scale: 0.05–8)")
        page = self._page(document_id, index)
        clip = self.fitz.Rect(x, y, x + width, y + height) & page.rect
        if clip.is_empty:
            raise ApiError("Tile does not intersect the page")
        # Round-out raster bounds, rather than width*height alone, account for fractional origins.
        pixel_width = math.ceil(clip.x1 * scale) - math.floor(clip.x0 * scale)
        pixel_height = math.ceil(clip.y1 * scale) - math.floor(clip.y0 * scale)
        if pixel_width * pixel_height > self.PIXEL_LIMIT:
            raise ApiError("Tile exceeds the 4 million pixel budget; request smaller regions")
        key = (document_id, index, float(scale), tuple(clip))
        if key in self.tiles:
            self.hits += 1
            self.tiles.move_to_end(key)
            return self.tiles[key][0]
        self.misses += 1
        render_started = time.monotonic()
        try:
            pixmap = page.get_pixmap(matrix=self.fitz.Matrix(scale, scale), clip=clip, alpha=False)
            cost = pixmap.width * pixmap.height * 4
            png = pixmap.tobytes("png")
            del pixmap
        finally:
            self.render_last_ms = (time.monotonic() - render_started) * 1000
            self.render_max_ms = max(self.render_max_ms, self.render_last_ms)
            self.render_total_ms += self.render_last_ms
        self.renders += 1
        while self.tiles and (self.tile_bytes + cost > self.TILE_BUDGET or len(self.tiles) >= self.TILE_LIMIT):
            _, (_, old_cost) = self.tiles.popitem(last=False)
            self.tile_bytes -= old_cost
        if cost <= self.TILE_BUDGET:
            self.tiles[key] = (png, cost)
            self.tile_bytes += cost
        return png

    def save_annotations(self, document_id, annotations, revision, ai_history=None, *, local_edits=None):
        return self._call(self._save_annotations, document_id, annotations, revision, ai_history, local_edits)

    def validate_draft(self, document_id, annotations, version=SIDECAR_VERSION, ai_history=None):
        return self._call(self._validate_draft, document_id, annotations, version, ai_history)

    def _validate_draft(self, document_id, annotations, version, ai_history=None):
        row = self._row(document_id)
        if type(version) is not int or not 1 <= version <= SIDECAR_VERSION:
            raise ApiError("Unsupported draft format version")
        result = {"annotations": json.loads(self._validate_annotations(
            annotations, row["page_count"], allow_import_source=version >= 5, allow_erasures=version >= 6,
            allow_ink_only=version >= 7, allow_card_links=version >= 8, allow_position_links=version >= 9,
            allow_card_layout_version=version >= 10, allow_ai=version >= 11, allow_v12=version >= 12, allow_v13=version >= 13, allow_v15=version >= 15, allow_v16=version >= 16, allow_v17=version >= 17, allow_image_link=version >= 18))}
        if ai_history is not None:
            result["aiHistory"] = ai_history
            self._payload_history(result, row["page_count"], version)
        return result

    def drafts(self, document_id):
        return self._call(self._drafts, document_id)

    def _drafts(self, document_id):
        row = self._row(document_id)
        path = self.root / "drafts" / (document_id + ".json")
        if not path.exists():
            return {"draft": None, "recoveryDraft": None, "recoveryDrafts": []}
        try:
            if path.stat().st_size > DRAFT_MAX_BYTES:
                raise ValueError()
            result = json.loads(path.read_text(encoding="utf-8"))
            if (not isinstance(result, dict) or not {"draft", "recoveryDraft"} <= set(result) or
                    set(result) - {"draft", "recoveryDraft", "recoveryDrafts", "sidecarVersion"}):
                raise ValueError()
            version = 0
            if "sidecarVersion" in result:
                version = result.pop("sidecarVersion")
                if type(version) is not int or not 8 <= version <= SIDECAR_VERSION:
                    raise ValueError()
            result.setdefault("recoveryDrafts", [])
            if not isinstance(result["recoveryDrafts"], list) or len(result["recoveryDrafts"]) > 20:
                raise ValueError()
            records = [result["draft"], result["recoveryDraft"], *result["recoveryDrafts"]]
            self._validate_draft_records(document_id, row["page_count"], records, version=version,
                                         require_assets=False)
            return result
        except (ApiError, ValueError, OSError):
            raise ApiError("Recovery draft file is invalid; it has been retained", 409)

    def _validate_draft_records(self, document_id, count, drafts, version=SIDECAR_VERSION, require_assets=True):
        for draft in drafts:
            if draft is None:
                continue
            if not isinstance(draft, dict) or not {"revision", "annotations", "at"} <= set(draft) or set(draft) - {"revision", "annotations", "at", "saveAttempt","aiHistory"}:
                raise ApiError("Invalid draft")
            at = draft["at"]
            if type(draft["revision"]) is not int or draft["revision"] < 0 or not ((isinstance(at, str) and 1 <= len(at) <= 128) or (type(at) is int and 0 <= at <= 999999999999999)):
                raise ApiError("Invalid draft metadata")
            self._validate_annotations(draft["annotations"], count, require_assets=require_assets,
                                       allow_card_links=version >= 8, allow_position_links=version >= 9,
                                       allow_card_layout_version=version >= 10, allow_ai=version >= 11, allow_v12=version >= 12, allow_v13=version >= 13, allow_v15=version >= 15, allow_v16=version >= 16, allow_v17=version >= 17, allow_image_link=version >= 18)
            self._payload_history(draft, count, version, require_assets)
            attempt = draft.get("saveAttempt")
            if attempt is not None:
                if not isinstance(attempt, dict) or not {"revision", "annotations"} <= set(attempt) or set(attempt) - {"revision", "annotations", "documentId", "snapshot","aiHistory"}:
                    raise ApiError("Invalid draft saveAttempt")
                if type(attempt["revision"]) is not int or attempt["revision"] < 0 or ("documentId" in attempt and attempt["documentId"] != document_id) or ("snapshot" in attempt and not isinstance(attempt["snapshot"], str)):
                    raise ApiError("Invalid draft saveAttempt")
                self._validate_annotations(attempt["annotations"], count, require_assets=require_assets,
                                           allow_card_links=version >= 8, allow_position_links=version >= 9,
                                           allow_card_layout_version=version >= 10, allow_ai=version >= 11, allow_v12=version >= 12, allow_v13=version >= 13, allow_v15=version >= 15, allow_v16=version >= 16, allow_v17=version >= 17, allow_image_link=version >= 18)
                self._payload_history(attempt, count, version, require_assets)

    def save_drafts(self, document_id, data):
        return self._call(self._save_drafts, document_id, data)

    def _save_drafts(self, document_id, data):
        row = self._row(document_id)
        if not isinstance(data, dict) or not {"draft", "recoveryDraft"} <= set(data) or set(data) - {"draft", "recoveryDraft", "recoveryDrafts"}:
            raise ApiError("draft and recoveryDraft are required")
        previous = self._drafts(document_id)
        archive = data.get("recoveryDrafts")
        if archive is None and "recoveryDrafts" not in data:
            archive = [] if data["draft"] is None and data["recoveryDraft"] is None else previous["recoveryDrafts"][:]
        if not isinstance(archive, list) or len(archive) > 20 or any(item is None for item in archive):
            raise ApiError("recoveryDrafts must be an array of at most 20 drafts")
        archive = archive[:]
        old = previous["recoveryDraft"]
        if old is not None and data["recoveryDraft"] is not None and old != data["recoveryDraft"] and old not in archive:
            archive.append(old)
        if len(archive) > 20:
            raise ApiError("Recovery archive is full; existing drafts have been retained", 409)
        data = {"draft": data["draft"], "recoveryDraft": data["recoveryDraft"], "recoveryDrafts": archive}
        self._validate_draft_records(document_id, row["page_count"], [data["draft"], data["recoveryDraft"], *archive])
        path = self.root / "drafts" / (document_id + ".json")
        if data["draft"] is None and data["recoveryDraft"] is None and not archive:
            path.unlink(missing_ok=True)
        else:
            # Older readers reject the extra disk field before loading or replacing a draft.
            stored = dict(data, sidecarVersion=SIDECAR_VERSION)
            try:
                encoded = json.dumps(stored, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode("utf-8")
            except (ValueError, TypeError):
                raise ApiError("Invalid draft JSON")
            if len(encoded) > DRAFT_MAX_BYTES:
                raise ApiError("Drafts exceed the 64 MiB recovery limit", 413)
            staged = None
            try:
                with tempfile.NamedTemporaryFile("wb", dir=str(path.parent), prefix=".draft-", delete=False) as target:
                    staged = Path(target.name)
                    target.write(encoded)
                    target.flush()
                    os.fsync(target.fileno())
                os.replace(str(staged), str(path))
            finally:
                if staged is not None:
                    staged.unlink(missing_ok=True)
        return data

    def _validate_annotations(self, annotations, count, require_assets=True, allow_notes_overflow=True, allow_text=True,
                              allow_import_source=True, allow_erasures=True, allow_ink_only=True, allow_card_links=True,
                              allow_position_links=True, allow_card_layout_version=True, allow_ai=True, allow_v12=True, allow_v13=True, allow_v15=True, allow_v16=True, allow_v17=True, allow_image_link=True, complete=True):
        if not isinstance(annotations, list) or len(annotations) > 100000:
            raise ApiError("annotations must be an array with at most 100000 entries")
        identifiers = set()
        caption_anchors = set()
        position_targets, linked_targets = set(), set()
        def finite_number(value):
            if type(value) not in (int, float):
                return False
            try:
                return math.isfinite(value)
            except OverflowError:
                return False

        def validate_color(value):
            return isinstance(value, str) and re.fullmatch(r"#[a-fA-F0-9]{6}", value)

        def register_id(value):
            if value in identifiers:
                raise ApiError("Annotation IDs must be unique")
            identifiers.add(value)

        def valid_annotation_id(value):
            return isinstance(value, str) and 0 < len(value) <= 256

        def valid_page_index(value):
            return type(value) is int and 0 <= value < count

        def validate_position_link(note):
            if set(note) - {"ai"} != {"id", "type", "pageIndex", "position", "cardSize", "target",
                            "description", "createdAt", "updatedAt"}:
                raise ApiError("Invalid position link fields")
            position = note["position"]
            if (not isinstance(position, dict) or set(position) != {"x", "y"} or
                    not all(finite_number(value) and abs(value) <= 1_000_000 for value in position.values())):
                raise ApiError("Invalid position link position")
            size = note["cardSize"]
            if (not isinstance(size, dict) or set(size) != {"width", "height"} or
                    not all(finite_number(value) and 0 < value <= 1_000_000 for value in size.values())):
                raise ApiError("Invalid position link cardSize")
            target = note["target"]
            if isinstance(target, dict) and target.get("kind") == "object":
                if (not allow_v17 or set(target) != {"kind", "id", "part"} or
                        not valid_annotation_id(target["id"]) or target["id"] == note["id"] or
                        target["part"] not in ("source", "card", "image", "link")):
                    raise ApiError("Invalid object link target (requires v17)")
                # The target may be temporarily absent after a delete or an AI undo.
            elif (not isinstance(target, dict) or set(target) != {"pageIndex", "y"} or
                    not valid_page_index(target["pageIndex"]) or not finite_number(target["y"]) or
                    abs(target["y"]) > 1_000_000):
                raise ApiError("Invalid position link target")
            if not isinstance(note["description"], str) or len(note["description"]) > 2000:
                raise ApiError("Position link description must be at most 2000 characters")
            if not all(isinstance(note[key], str) for key in ("createdAt", "updatedAt")):
                raise ApiError("Position link timestamps must be strings")

        def valid_import_source(source):
            return (isinstance(source, dict) and
                    set(source) == {"provider", "document", "record", "role", "hash"} and
                    source["provider"] == "bookxnote" and source["role"] in ("mark", "body", "image", "ink") and
                    all(isinstance(source[key], str) and re.fullmatch(r"[a-f0-9]{64}", source[key])
                        for key in ("document", "record", "hash")))

        for note in annotations:
            if not isinstance(note, dict) or not valid_annotation_id(note.get("id")):
                raise ApiError("Each annotation requires a string id")
            register_id(note["id"])
            if "ai" in note and (not allow_ai or note["ai"] is not True or
                                 note.get("type", "highlight") not in (("text","link","highlight","region","ink","image") if allow_v16 else ("text","link","highlight","region"))):
                raise ApiError("AI ownership requires a supported annotation and format v11")
            if not valid_page_index(note.get("pageIndex")):
                raise ApiError("Annotation pageIndex is outside this document")
            if note.get("type") == "link":
                if not allow_position_links:
                    raise ApiError("Position links require format v9")
                validate_position_link(note)
                position_targets.add(note["id"])
                continue
            note.setdefault("type", "highlight")
            if "cardAnchorId" in note and (not allow_v17 or not valid_annotation_id(note["cardAnchorId"])):
                raise ApiError("Invalid caption identity (requires v17)")
            if any(note.get(field) for field in ("comment", "commentHtml", "commentSource")):
                origin = note.get("cardOrigin")
                anchor = note.get("cardAnchorId") or (origin.get("id") if isinstance(origin, dict) else None) or note["id"]
                if not valid_annotation_id(anchor) or anchor in caption_anchors:
                    raise ApiError("Caption identities must be unique")
                caption_anchors.add(anchor)
            note.setdefault("style", "light")
            if not isinstance(note["type"], str) or note["type"] not in ("highlight", "region", "ink", "image", "text") or (note["type"] == "text" and not allow_text):
                raise ApiError("Unknown annotation type")
            if "erased" in note:
                raise ApiError("Unsupported annotation erased field")
            if "stretchImage" in note and (note["type"] != "image" or type(note["stretchImage"]) is not bool):
                raise ApiError("stretchImage must be a boolean on image annotations")
            if "inkOnly" in note:
                if not allow_ink_only or note["type"] != "ink" or type(note["inkOnly"]) is not bool:
                    raise ApiError("inkOnly must be a boolean on ink annotations in format v7")
                if note["inkOnly"] and any(not isinstance(note.get(field, ""), str) or note.get(field, "").strip()
                                           for field in ("comment", "commentHtml", "commentSource")):
                    raise ApiError("Ink-only annotations cannot contain comment text")
            if "erasures" in note:
                erasures = note["erasures"]
                if (not allow_erasures or note["type"] != "ink" or not isinstance(erasures, list) or
                        not 1 <= len(erasures) <= 4096):
                    raise ApiError("Ink erasures must contain 1 to 4096 paths in format v6")
                point_count = 0
                for erasure in erasures:
                    if not isinstance(erasure, dict) or set(erasure) != {"points", "width"}:
                        raise ApiError("Each erasure must contain only points and width")
                    points = erasure["points"]
                    if not isinstance(points, list) or not points:
                        raise ApiError("Erasure points must be a nonempty array")
                    point_count += len(points)
                    if point_count > 100000:
                        raise ApiError("Ink erasures exceed the 100000 point limit")
                    for point in points:
                        if (not isinstance(point, list) or len(point) != 2 or
                                not all(finite_number(v) and 0 <= v <= 1 for v in point)):
                            raise ApiError("Erasure points must contain normalized finite x and y numbers")
                    if not finite_number(erasure["width"]) or not 0 < erasure["width"] <= 200:
                        raise ApiError("Erasure width must be positive and at most 200 points")
            if "importSource" in note and (not allow_import_source or not valid_import_source(note["importSource"])):
                raise ApiError("Invalid annotation importSource")
            if "cardPageIndex" in note or "cardOrigin" in note:
                if not allow_card_links or note["type"] == "text" or "position" not in note:
                    raise ApiError("Card links require format v8, a source annotation, and a card position")
                if "cardPageIndex" in note:
                    card_page = note["cardPageIndex"]
                    if type(card_page) is not int or not 0 <= card_page < count:
                        raise ApiError("Annotation cardPageIndex is outside this document")
                if "cardOrigin" in note:
                    origin = note["cardOrigin"]
                    if (not isinstance(origin, dict) or set(origin) - {"id", "importSource", "quote"} or
                            not valid_annotation_id(origin.get("id")) or
                            ("quote" in origin and not isinstance(origin["quote"], str)) or
                            ("importSource" in origin and not valid_import_source(origin["importSource"]))):
                        raise ApiError("Invalid annotation cardOrigin")
                    register_id(origin["id"])
            if note["type"] == "text":
                if set(note) - {"id", "type", "pageIndex", "position", "comment", "commentHtml", "commentSource",
                                "cardSize", "cardAnchorId", "color", "style", "textColor", "quote",
                                "createdAt", "updatedAt", "importSource", "ai"}:
                    raise ApiError("Unsupported text annotation field")
                if any(field in note for field in ("rects", "assetId", "strokes", "surface")):
                    raise ApiError("Text annotations cannot contain geometry, strokes or attached images")
                if "position" not in note or any(not isinstance(note.get(field), str) for field in ("comment", "commentHtml", "commentSource")):
                    raise ApiError("Text annotations require position and all three text representations")
            if not isinstance(note["style"], str) or note["style"] not in HIGHLIGHT_STYLES:
                raise ApiError("Unknown annotation style")
            for field in ("quote", "comment", "commentHtml", "commentSource", "createdAt", "updatedAt"):
                if field in note and not isinstance(note[field], str):
                    raise ApiError("Annotation %s must be a string" % field)
            if "color" in note and not validate_color(note["color"]):
                raise ApiError("Annotation color must be a six-digit hex color")
            if "textColor" in note and note["textColor"] != "auto" and not validate_color(note["textColor"]):
                raise ApiError("Annotation textColor must be auto or a six-digit hex color")
            if "position" in note:
                position = note["position"]
                if (not isinstance(position, dict) or
                        not all(finite_number(position.get(axis)) for axis in ("x", "y"))):
                    raise ApiError("Annotation position must contain finite x and y numbers")
            if "cardSize" in note:
                size = note["cardSize"]
                if (not isinstance(size, dict) or
                        not all(finite_number(size.get(axis)) and 0 < size[axis] <= 1_000_000
                                for axis in ("width", "height")) or
                        ("autoHeight" in size and type(size["autoHeight"]) is not bool)):
                    raise ApiError("Annotation cardSize must contain valid width and height and optional autoHeight")
                if "zoomLevel" in size and (type(size["zoomLevel"]) is not int or not 1 <= size["zoomLevel"] <= 5):
                    raise ApiError("Annotation cardSize zoomLevel must be an integer from 1 to 5")
                if "layoutVersion" in size:
                    if not allow_card_layout_version:
                        raise ApiError("Annotation cardSize layoutVersion requires format v10")
                    if type(size["layoutVersion"]) is not int or size["layoutVersion"] not in ((2, 3) if allow_v15 else (2,)):
                        raise ApiError("Unsupported annotation cardSize layoutVersion")
            if "surface" in note and (note["type"] != "image" or note["surface"] not in ("pdf", "notes")):
                raise ApiError("Annotation surface must be pdf or notes on an image")
            rects = note.get("rects")
            if note["type"] != "text" and (not isinstance(rects, list) or not rects):
                raise ApiError("Annotation rects must be a nonempty array")
            for rect in rects if note["type"] != "text" else []:
                if (not isinstance(rect, list) or len(rect) != 4 or
                    not all(finite_number(v) for v in rect)):
                    raise ApiError("Annotation rectangles must use normalized page coordinates")
                notes_image = allow_notes_overflow and note["type"] == "image" and note.get("surface") == "notes"
                if (rect[2] < 0 or rect[3] < 0 or
                        (not notes_image and (min(rect) < 0 or rect[0] + rect[2] > 1.001 or rect[1] + rect[3] > 1.001))):
                    raise ApiError("Annotation rectangles must use normalized page coordinates")
                # A vertical/horizontal ink stroke at the page edge can have one
                # zero-sized bounding dimension. Other marks need a visible area.
                if (rect[2] == 0 or rect[3] == 0) and note["type"] != "ink":
                    raise ApiError("Annotation rectangles must have positive width and height")
                if rect[2] == 0 and rect[3] == 0:
                    raise ApiError("Annotation rectangles must have a visible extent")
            if "strokes" in note or note["type"] == "ink":
                strokes = note.get("strokes")
                if not isinstance(strokes, list) or not strokes:
                    raise ApiError("Annotation strokes must be a nonempty array")
                for stroke in strokes:
                    if not isinstance(stroke, dict):
                        raise ApiError("Each stroke must be an object")
                    points = stroke.get("points")
                    if not isinstance(points, list) or not points:
                        raise ApiError("Stroke points must be a nonempty array")
                    for point in points:
                        if (not isinstance(point, list) or len(point) != 2 or
                                not all(finite_number(v) and 0 <= v <= 1 for v in point)):
                            raise ApiError("Stroke points must contain normalized finite x and y numbers")
                    if "bezierKnots" in stroke:
                        knots = stroke["bezierKnots"]
                        if (not isinstance(knots, list) or not 3 <= len(knots) <= 100_000
                                or knots[0] != points[0] or knots[-1] != points[-1]
                                or any(not isinstance(p, list) or len(p) != 2 or
                                       not all(finite_number(v) and 0 <= v <= 1 for v in p) for p in knots)):
                            raise ApiError("Bezier knots must be normalized points with matching stroke endpoints")
                    if not finite_number(stroke.get("width")) or not 0 < stroke["width"] <= 100:
                        raise ApiError("Stroke width must be positive and at most 100 points")
                    if "color" in stroke and not validate_color(stroke["color"]):
                        raise ApiError("Stroke color must be a six-digit hex color")
            if "positionLinkId" in note:
                target = note["positionLinkId"]
                source_allowed = (note["type"] == "highlight" or
                                  (allow_v13 and note["type"] in ("region", "ink") and not note.get("inkOnly")) or
                                  (allow_image_link and note["type"] == "image" and note.get("assetId")))
                if (not allow_v12 or not source_allowed or not valid_annotation_id(target)
                        or target == note["id"] or target in linked_targets or
                        any(note.get(key, "").strip() for key in ("comment", "commentHtml", "commentSource"))):
                    raise ApiError("Invalid source mark to position link association")
                linked_targets.add(target)
            if "svgAssetId" in note:
                if not allow_v12 or note["type"] != "image" or not note.get("assetId"):
                    raise ApiError("Vector images require an image and format v12")
                vector = valid_id(note["svgAssetId"])
                if require_assets and not (self.root / "assets" / (vector + ".svg")).is_file():
                    raise ApiError("Vector image is missing from this library")
            if "assetId" in note:
                valid_id(note["assetId"])
        if complete and not linked_targets.issubset(position_targets):
            raise ApiError("Annotation references a missing position link")
        if require_assets:
            for asset_id in self._asset_ids(annotations):
                if not (self.root / "assets" / (asset_id + ".png")).is_file():
                    raise ApiError("Annotation references an image that is missing from this library")
        try:
            encoded = json.dumps(annotations, ensure_ascii=False, allow_nan=False)
            encoded_size = len(encoded.encode("utf-8"))
        except (ValueError, TypeError):
            raise ApiError("Annotations must contain valid finite JSON values")
        if encoded_size > 16 * 1024 * 1024:
            raise ApiError("Annotations exceed the 16 MiB limit")
        return encoded

    def _payload_history(self, payload, count, version, require_assets=True):
        if "aiHistory" not in payload:
            return empty_ai_history()
        history = payload["aiHistory"]
        if version < 11:
            raise ApiError("AI history requires format v11")
        if (not isinstance(history, dict) or not {"cursor", "batches"} <= set(history) or
                set(history) - ({"cursor", "batches", "audit"} if version >= 14 else {"cursor", "batches"}) or
                not isinstance(history["batches"], list) or len(history["batches"]) > 120 or
                type(history["cursor"]) is not int or not 0 <= history["cursor"] <= len(history["batches"])):
            raise ApiError("Invalid AI history or cursor")

        def content(note):
            if note is None:
                return None
            skip = {"position", "cardSize", "color", "style", "textColor", "cardPageIndex", "createdAt", "updatedAt"}
            if note["type"] in ("text", "link"):
                skip.add("pageIndex")
            if version >= 16 and note["type"] == "image":
                skip.update(("pageIndex", "surface", "rects"))
            return {key:value for key, value in note.items() if key not in skip}

        chain, at_cursor, batch_ids = {}, {}, set()
        for i, batch in enumerate(history["batches"]):
            if (not isinstance(batch, dict) or set(batch) != {"id", "scope", "changes"} or
                    not isinstance(batch["id"], str) or not 1 <= len(batch["id"]) <= 256 or
                    batch["id"] in batch_ids or not isinstance(batch["changes"], list) or
                    not 1 <= len(batch["changes"]) <= 100000):
                raise ApiError("Invalid or duplicate AI batch")
            batch_ids.add(batch["id"])
            if batch["scope"] is not None:
                validate_ai_scope(batch["scope"], count)
            before, after, ids = [], [], set()
            for change in batch["changes"]:
                if (not isinstance(change, dict) or set(change) != {"id","before","after","index"} or
                        not isinstance(change["id"], str) or not 1 <= len(change["id"]) <= 256 or
                        change["id"] in ids or type(change["index"]) is not int or not 0 <= change["index"] <= 100000 or
                        change["before"] is None and change["after"] is None):
                    raise ApiError("Invalid AI history operation")
                ids.add(change["id"])
                for side, records in (("before", before), ("after", after)):
                    record = change[side]
                    if record is not None:
                        if (not isinstance(record, dict) or record.get("id") != change["id"] or record.get("ai") is not True):
                            raise ApiError("AI history must reference its own annotation")
                        records.append(record)
            self._validate_annotations(before, count, require_assets=require_assets, allow_v12=version >= 12, allow_v13=version >= 13, allow_v15=version >= 15, allow_v16=version >= 16, allow_v17=version >= 17, allow_image_link=version >= 18, complete=False)
            self._validate_annotations(after, count, require_assets=require_assets, allow_v12=version >= 12, allow_v13=version >= 13, allow_v15=version >= 15, allow_v16=version >= 16, allow_v17=version >= 17, allow_image_link=version >= 18, complete=False)
            for change in batch["changes"]:
                key = change["id"]
                previous, following = content(change["before"]), content(change["after"])
                if ((key in chain and chain[key] != previous) or
                        previous and following and previous["type"] != following["type"]):
                    raise ApiError("Inconsistent AI history chain")
                chain[key] = following
                if i < history["cursor"]:
                    at_cursor[key] = following
                elif key not in at_cursor:
                    at_cursor[key] = previous
        for note in payload["annotations"]:
            if note["id"] in at_cursor and at_cursor.pop(note["id"]) != content(note):
                raise ApiError("AI history does not match the current annotation")
            alias = note.get("cardOrigin", {}).get("id")
            if alias in chain and (version < 16 or at_cursor.get(alias) is not None):
                raise ApiError("AI history conflicts with an existing annotation alias")
        if any(expected is not None for expected in at_cursor.values()):
            raise ApiError("AI history references a missing current annotation")
        if "audit" in history:
            validate_ai_versions(history["audit"], count, history["batches"], history["cursor"], version)
        return history

    def _package_assets(self, annotations, history):
        records = list(annotations)
        if history:
            records.extend(ai_history_records(history))
        assets = {key: ".png" for key in self._asset_ids(records)}
        for record in records:
            if record.get("svgAssetId"):
                key = valid_id(record["svgAssetId"])
                if assets.get(key) == ".png":
                    raise ApiError("Conflicting vector and raster asset references")
                assets[key] = ".svg"
        return assets

    def _save_annotations(self, document_id, annotations, revision, ai_history=None, local_edits=None):
        row = self._row(document_id)
        if type(revision) is not int:
            raise ApiError("revision must be an integer")
        if not row["source_path"]:
            raise ApiError("请先为旧笔记选择原 PDF，之后按 Ctrl+S 将批注保存到 PDF 旁。", 428)
        path = self._source(row)
        with locked(notes_path(path)):
            self._check_source(row)
            current = self._read_notes(row)
            if revision != current["revision"]:
                raise ApiError("Document was changed elsewhere; reload before saving", 409)
            self._validate_annotations(annotations, row["page_count"])
            if ai_history is None:
                if current.get("aiHistory", {}).get("batches") or current.get("aiHistory", {}).get("audit"):
                    raise ApiError("This PDF requires its AI history when saving", 409)
                ai_history = empty_ai_history()
            self._payload_history({"annotations":annotations, "aiHistory":ai_history}, row["page_count"], SIDECAR_VERSION)
            updated = timestamp()
            self._write_notes(row, annotations, revision + 1, updated, ai_history=ai_history)
            with self.db:
                self.db.execute("UPDATE documents SET sidecar_ready=1,revision=?,updated_at=? WHERE id=?",
                                (revision + 1, updated, document_id))
        if local_edits is not None:
            previous = {note["id"]:note for note in current["annotations"]}
            for note in annotations:
                old = previous.pop(note["id"], None)
                if note != old and not note.get("inkOnly"):
                    local_edits.append((note["id"], note.get("updatedAt") or note.get("createdAt") or ""))
            local_edits.extend((key,None) for key in previous)
        return {"revision": revision + 1, "updatedAt": updated}

    def _store_vector(self, path, *, restoring=False):
        from svg_assets import read_vector
        content = read_vector(path, restoring=restoring)
        key = hashlib.sha256(content).hexdigest()
        target = self.root / "assets" / (key + ".svg")
        staged = self.new_temp(".svg")
        try:
            staged.write_bytes(content)
            os.replace(str(staged), str(target))
        finally:
            staged.unlink(missing_ok=True)
        return key, content

    def _restore_asset(self, path):
        if path.suffix == ".svg":
            try:
                # Legacy vectors may include inert focus/pointer presentation.
                # Their validated bytes are addressed by hash in existing archives.
                return self._store_vector(path, restoring=True)[0]
            except Exception as error:
                raise ApiError("无效的 SVG 矢量资源。") from error
        try:
            validate_stored_png(path, self.ASSET_PIXEL_LIMIT)
            # Recompressing the same RGBA pixels on another platform can change
            # their DEFLATE bytes and invalidate all saved and replay asset IDs.
            key = digest_file(path)
            os.replace(path, self.root / "assets" / (key + ".png"))
            return key
        except Exception as error:
            raise ApiError("无效的 PNG 图片资源。") from error

    def add_vector(self, path, *, browser_preview=False):
        return self._call(self._add_vector, Path(path), browser_preview)

    def _add_vector(self, path, browser_preview=False):
        preview = self.new_temp(".png")
        try:
            vector_id, content = self._store_vector(path)
            with self.fitz.open(stream=content, filetype="svg") as doc:
                page = doc[0]
                width, height = page.rect.width, page.rect.height
                if not (0 < width < 100000 and 0 < height < 100000):
                    raise ValueError("SVG 尺寸无效。")
                if browser_preview:
                    return dict(svgAssetId=vector_id, width=width, height=height)
                factor = min(2, 2048 / max(width, height))
                page.get_pixmap(matrix=self.fitz.Matrix(factor, factor), alpha=True).save(str(preview))
            result = self._add_asset(preview)
            return dict(result, svgAssetId=vector_id, width=width, height=height)
        except Exception as error:
            raise ApiError("无法导入 SVG：" + str(error)) from error
        finally:
            preview.unlink(missing_ok=True)

    def add_asset(self, path):
        return self._call(self._add_asset, Path(path))

    def _add_asset(self, path):
        from PIL import Image, ImageOps
        import warnings
        staged = self.new_temp(".png")
        try:
            with warnings.catch_warnings():
                warnings.simplefilter("error", Image.DecompressionBombWarning)
                with Image.open(str(path)) as image:
                    if image.format not in ("PNG", "JPEG", "WEBP"):
                        raise ApiError("Only PNG, JPEG and WebP images are supported")
                    if image.width * image.height > self.ASSET_PIXEL_LIMIT:
                        raise ApiError("Image exceeds the 24 million pixel limit")
                    image.verify()
                with Image.open(str(path)) as image:
                    image = ImageOps.exif_transpose(image).convert("RGBA")
                    width, height = image.size
                    image.save(str(staged), "PNG")
            asset_id = digest_file(staged)
            os.replace(str(staged), str(self.root / "assets" / (asset_id + ".png")))
            return {"id": asset_id, "width": width, "height": height}
        except ApiError:
            raise
        except Exception:
            raise ApiError("Could not decode this image")
        finally:
            staged.unlink(missing_ok=True)

    def file_path(self, document_id):
        return Path(self._call(self._file_path, document_id))

    def _file_path(self, document_id):
        return str(self._check_source(self._row(document_id)))

    def original_file_path(self, document_id):
        path = Path(self._call(self._indexed_source_path, document_id))
        if not path.is_file():
            raise ApiError("找不到这份 PDF，请从新位置重新打开文件。", 404)
        return path

    def _indexed_source_path(self, document_id):
        valid_id(document_id)
        row = self.db.execute("SELECT source_path FROM documents WHERE id=?", (document_id,)).fetchone()
        if row is None:
            raise ApiError("找不到这份 PDF 的文档记录。", 404)
        if not row["source_path"]:
            raise ApiError("这份旧笔记还未关联原 PDF，请先选择原文件。", 428)
        return row["source_path"]

    def _row_exists(self, document_id):
        self._row(document_id)

    def asset_path(self, asset_id, suffix=".png"):
        valid_id(asset_id)
        path = self.root / "assets" / (asset_id + suffix)
        if not path.is_file():
            raise ApiError("Image not found", 404)
        return path

    @staticmethod
    def _asset_ids(value):
        result = set()
        if isinstance(value, dict):
            if value.get("type") == "link":
                return result
            for key, child in value.items():
                if key == "assetId" and isinstance(child, str):
                    result.add(valid_id(child))
                else:
                    result.update(PdfBackend._asset_ids(child))
        elif isinstance(value, list):
            for child in value:
                result.update(PdfBackend._asset_ids(child))
        elif isinstance(value, str):
            result.update(re.findall(r"/api/assets/([a-f0-9]{64})", value))
        return result

    def export(self, document_id):
        return self._call(self._export, document_id)

    def _export(self, document_id):
        data = self._document(document_id)
        data.pop("cardDisplayVersion")  # A restored document uses its own local display marker.
        if not data["aiHistory"]["batches"] and not data["aiHistory"].get("audit"):
            data.pop("aiHistory")
        assets = self._package_assets(data["annotations"], data.get("aiHistory"))
        for asset_id, suffix in assets.items():
            self.asset_path(asset_id, suffix)  # Fail clearly rather than silently dropping referenced images.
        target = self.new_temp(".zip")
        try:
            with zipfile.ZipFile(str(target), "w", compression=zipfile.ZIP_DEFLATED) as archive:
                archive.write(self._file_path(document_id), "document.pdf")
                data["backupVersion"] = BACKUP_VERSION
                payload = json.dumps(data, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode("utf-8")
                if len(payload) > 16 * 1024 * 1024:
                    raise ApiError("Backup annotations exceed 16 MiB", 413)
                archive.writestr("annotations.json", payload)
                archive.writestr("README.txt", f"PDF Noter backup v{BACKUP_VERSION}\nOriginal PDF: document.pdf\n"
                                 "PDF marks use normalized coordinates on the rotated visible page.\n"
                                 "Position links store card placement and a target within the same PDF.\n"
                                 "Restore through PDF Noter's Import backup action.\n")
                # Older importers reject this marker rather than misinterpreting newer annotations.
                archive.writestr(f"backup-v{BACKUP_VERSION}", "")
                for asset_id, suffix in sorted(assets.items()):
                    archive.write(str(self.asset_path(asset_id, suffix)), "assets/" + asset_id + suffix)
            return target
        except Exception:
            target.unlink(missing_ok=True)
            raise

    def import_backup(self, path, destination=None):
        return self._call(self._import_backup, Path(path), destination)

    def _import_backup(self, path, destination=None):
        staged = []
        try:
            with zipfile.ZipFile(str(path)) as archive:
                entries = archive.infolist()
                names = [entry.filename for entry in entries]
                if len(names) != len(set(names)) or len(entries) > 10004:
                    raise ApiError("Backup contains duplicate or too many entries")
                if sum(entry.file_size for entry in entries) > 1024 * 1024 * 1024:
                    raise ApiError("Expanded backup exceeds 1 GiB")
                backup_markers = {f"backup-v{version}" for version in range(2, BACKUP_VERSION + 1)}
                allowed = re.compile(r"(?:document\.pdf|annotations\.json|README\.txt|assets/[a-f0-9]{64}\.(?:png|svg))\Z")
                if any(name not in backup_markers and not allowed.fullmatch(name) for name in names):
                    raise ApiError("Backup contains an unsupported entry")
                if "document.pdf" not in names or "annotations.json" not in names:
                    raise ApiError("Backup must include document.pdf and annotations.json")
                if archive.getinfo("annotations.json").file_size > 16 * 1024 * 1024:
                    raise ApiError("Backup annotations exceed 16 MiB")
                metadata = json.loads(archive.read("annotations.json").decode("utf-8"))
                if (not isinstance(metadata, dict) or type(metadata.get("backupVersion", 1)) is not int or
                        not 1 <= metadata.get("backupVersion", 1) <= BACKUP_VERSION):
                    raise ApiError("Invalid or unsupported backup metadata")
                version = metadata.get("backupVersion", 1)
                markers = set(names) & backup_markers
                expected_markers = {f"backup-v{version}"} if version >= 2 else set()
                if markers != expected_markers and not (version == 2 and not markers):
                    raise ApiError("Backup version marker does not match its metadata")
                pdf_path = self.new_temp(".pdf")
                staged.append(pdf_path)
                with archive.open("document.pdf") as source, open(pdf_path, "wb") as pdf_output:
                    shutil.copyfileobj(source, pdf_output, 1024 * 1024)
                document_id = digest_file(pdf_path)
                # Existing copies are intentionally never overwritten by backup restoration.
                if destination is None and self.db.execute("SELECT id FROM documents WHERE id=?", (document_id,)).fetchone():
                    raise ApiError("This PDF is already in your library; backup restore does not overwrite notes", 409)
                document = self.fitz.open(str(pdf_path), filetype="pdf")
                try:
                    encoded = self._validate_annotations(metadata.get("annotations"), document.page_count,
                                                         require_assets=False, allow_notes_overflow=version >= 3,
                                                         allow_text=version >= 4, allow_import_source=version >= 5,
                                                         allow_erasures=version >= 6, allow_ink_only=version >= 7,
                                                         allow_card_links=version >= 8, allow_position_links=version >= 9,
                                                         allow_card_layout_version=version >= 10, allow_ai=version >= 11, allow_v12=version >= 12, allow_v13=version >= 13, allow_v15=version >= 15, allow_v16=version >= 16, allow_v17=version >= 17, allow_image_link=version >= 18)
                    history = self._payload_history(metadata, document.page_count, version, require_assets=False)
                finally:
                    document.close()
                assets = self._package_assets(json.loads(encoded), history)
                for asset_id, suffix in assets.items():
                    name = "assets/" + asset_id + suffix
                    if name not in names:
                        raise ApiError("Backup is missing a referenced image")
                    asset_path = self.new_temp(suffix)
                    staged.append(asset_path)
                    with archive.open(name) as source, open(asset_path, "wb") as asset_output:
                        shutil.copyfileobj(source, asset_output, 1024 * 1024)
                    if digest_file(asset_path) != asset_id:
                        raise ApiError("Backup image hash does not match its ID")
                    if self._restore_asset(asset_path) != asset_id:
                        raise ApiError("Backup image is not a canonical PDF Noter image")
                if destination is not None:
                    if not isinstance(destination, str) or not Path(destination).is_absolute():
                        raise ApiError("请选择恢复 PDF 的完整本地路径。")
                    target = Path(destination).resolve()
                    if target.suffix.lower() != ".pdf" or not target.parent.is_dir():
                        raise ApiError("请选择有效的 PDF 保存位置。")
                    if target.exists() or notes_path(target).exists():
                        raise ApiError("恢复位置已有 PDF 或批注，未覆盖原文件。", 409)
                    # Exclusive create prevents a concurrent restore from overwriting a book.
                    with open(target, "xb") as output, open(pdf_path, "rb") as source:
                        shutil.copyfileobj(source, output, 1024 * 1024)
                    data = self._open_document(str(target), migrate_legacy=False)
                else:
                    data = self._add_document(pdf_path, metadata.get("name", "Restored.pdf"))
                self._save_annotations(data["id"], metadata["annotations"], 0, history)
                return self._document(data["id"])
        except ApiError:
            raise
        except Exception:
            raise ApiError("Could not read this PDF Noter backup")
        finally:
            for item in staged:
                try:
                    item.unlink(missing_ok=True)
                except PermissionError:
                    # A malformed native open may retain a handle until its exception
                    # traceback is collected at the executor boundary.
                    self.deferred_cleanup.append(item)

    def worker_stall(self, now):
        """Read plain scheduler counters without waiting on the MuPDF executor."""
        with self.metrics_lock:
            if self.active_started is None or now - self.active_started < .5:
                return None
            return {"op": self.active_operation, "ms": round((now-self.active_started)*1000),
                    "queued": self.queued_tasks}

    def health(self):
        return self._call(self._health)

    def _health(self):
        # These getters are placeholders returning None in PyMuPDF 1.24.11.
        # Preserve unavailable values rather than reporting a false zero or limit.
        store_bytes = self.fitz.TOOLS.store_size()
        store_limit = self.fitz.TOOLS.store_maxsize()
        with self.metrics_lock:
            queue_stats = {"queuedTasks": self.queued_tasks, "activeTasks": self.active_tasks,
                           "maxQueuedTasks": self.max_queued_tasks,
                           "maxOutstandingTasks": self.max_outstanding_tasks,
                           "tasksSubmitted": self.tasks_submitted, "tasksCompleted": self.tasks_completed,
                           "queuedCancelledTasks": self.queued_cancelled_tasks,
                           "completedAfterDisconnect": self.completed_after_disconnect,
                           "pendingCancellationCleanup": self.pending_cancellation_cleanup,
                           "lastQueueWaitMs": self.last_queue_wait_ms,
                           "maxQueueWaitMs": self.max_queue_wait_ms,
                           "totalQueueWaitMs": self.total_queue_wait_ms,
                           "activeOperation": self.active_operation,
                           "activeElapsedMs": ((time.monotonic() - self.active_started) * 1000
                                               if self.active_started is not None else 0.)}
        return {"ok": True, "application": "pdf-noter", "apiVersion": 14, "sidecarVersion": SIDECAR_VERSION, "translationLayoutVersion": 3, "engine": "MuPDF / PyMuPDF " + self.fitz.VersionBind,
                "viewCanvasScaleRange": list(VIEW_CANVAS_SCALE_RANGE),
                "cleanGridZoomVersion": 1,
                "workerThreads": 1, "pageCacheEntries": len(self.pages), "pageCacheLimit": self.PAGE_LIMIT,
                "openDocuments": len(self.documents), "tileCacheEntries": len(self.tiles),
                "tileCacheBytes": self.tile_bytes, "tileCacheBudget": self.TILE_BUDGET,
                "tileCacheLimit": self.TILE_LIMIT, "tileHits": self.hits, "tileMisses": self.misses,
                "renderCount": self.renders, "maxTilePixels": self.PIXEL_LIMIT,
                "renderLastMs": self.render_last_ms, "renderMaxMs": self.render_max_ms,
                "renderTotalMs": self.render_total_ms,
                "nativeStoreBytes": store_bytes, "nativeStoreLimitBytes": store_limit,
                "nativeStoreStatsAvailable": store_bytes is not None and store_limit is not None,
                **queue_stats}

    def demo(self):
        return self._call(self._demo)

    def _demo(self):
        previous = self.db.execute("SELECT value FROM settings WHERE key='demoDocumentId'").fetchone()
        if previous and self.db.execute("SELECT id FROM documents WHERE id=?", (previous[0],)).fetchone():
            row = self._row(previous[0])
            if not row["source_path"]:
                return self._open_document(str(self._source(row)), row["id"])
            return self._document(previous[0], opened=True)
        path = self.new_temp(".pdf")
        document = self.fitz.open()
        try:
            titles = ["Read, connect, remember", "Make the page your own", "A workspace that stays with you"]
            chinese = ["阅读 · 连接 · 记忆", "把想法留在页面旁边", "本地保存，随时继续"]
            paragraphs = [
                ["A book is a conversation across time.", "Select any sentence to keep a meaningful passage.",
                 "Write your response alongside the page.", "Your notes stay anchored when you zoom or scroll."],
                ["Reading is more powerful when ideas become visible.", "Highlight a passage. Add a thought. Draw a connection.",
                 "Use the pen for a sketch or drop an image into a note.", "Each small observation can become a new question."],
                ["This sample document was created for PDF Noter.", "Your original PDFs remain separate from annotations.",
                 "Export a backup to keep the PDF, notes and images together.", "Import your own PDF whenever you are ready."]]
            for index, title in enumerate(titles):
                page = document.new_page(width=595, height=842)
                page.draw_rect(self.fitz.Rect(0, 0, 595, 842), fill=(.99, .98, .96), color=None)
                page.draw_rect(self.fitz.Rect(48, 55, 54, 119), fill=(.24, .40, .33), color=None)
                page.insert_text((70, 76), "PDF NOTER  /  READING GUIDE", fontsize=9, color=(.3, .4, .35))
                page.insert_text((70, 110), title, fontsize=23, fontname="hebo", color=(.14, .22, .19))
                page.insert_text((70, 144), chinese[index], fontsize=16, fontname="china-s", color=(.3, .4, .35))
                for line, paragraph in enumerate(paragraphs[index]):
                    page.insert_text((70, 222 + line * 35), paragraph, fontsize=12, color=(.2, .24, .22))
                page.insert_text((70, 435), "选择文字做摘录，在右侧记录想法。", fontsize=13, fontname="china-s")
                page.insert_text((70, 465), "试试区域批注、画笔、插图与缩放。", fontsize=13, fontname="china-s")
                page.insert_text((70, 495), "右侧卡片可以移动和缩放；按 Ctrl+S 保存。", fontsize=13, fontname="china-s")
                page.draw_line((70, 745), (525, 745), color=(.75, .78, .73))
                page.insert_text((70, 770), "An original teaching fixture. No personal documents or notes.", fontsize=9)
                page.insert_text((515, 770), str(index + 1), fontsize=10)
            document.save(str(path), garbage=4, deflate=True)
            document.close()
            data = self._add_document(path, "阅读，让想法留下来.pdf")
            now = timestamp()
            notes = []
            for index, quote in enumerate(["A book is a conversation across time.",
                                            "Reading is more powerful when ideas become visible.",
                                            "Your original PDFs remain separate from annotations."]):
                text = self._text(data["id"], index)
                tokens = quote.split()
                words = text["words"]
                selected = []
                for start in range(len(words) - len(tokens) + 1):
                    if [word["text"] for word in words[start:start + len(tokens)]] == tokens:
                        selected = words[start:start + len(tokens)]
                        break
                notes.append({"id": "demo-note-" + str(index + 1), "type": "highlight", "pageIndex": index,
                              "rects": [word["rect"] for word in selected], "quote": quote,
                              "comment": ["阅读时，把触动你的句子留下来。也可以在这里写下自己的回应。",
                                          "想法不必一次完整：先记录，再连接。",
                                          "批注、图片与原 PDF 分开保存；导出备份后可以恢复到新的资料库。"][index],
                              "color": ["#83c5a8", "#f4d06f", "#8bb8e8"][index],
                              "position": {"x": 24, "y": 180}, "createdAt": now, "updatedAt": now})
            self._save_annotations(data["id"], notes, data["revision"])
            with self.db:
                self.db.execute("INSERT OR REPLACE INTO settings VALUES ('demoDocumentId',?)", (data["id"],))
            return self._document(data["id"])
        finally:
            if not document.is_closed:
                document.close()
            path.unlink(missing_ok=True)
