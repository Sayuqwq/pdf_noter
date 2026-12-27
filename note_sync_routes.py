"""Local reader HTTP routes for the personal Git sync client."""
import json
import sqlite3
from pathlib import Path
import re
import sys
from urllib.parse import parse_qs, urlsplit

from pdf_backend import ApiError
from sidecar import SidecarError


def route(handler, path, mutation):
    from note_sync_client import SyncError
    server = handler.server
    if (handler.headers.get("Origin") or handler.headers.get("Sec-Fetch-Mode")) and server.reader_role(
            handler.headers.get("X-Pdf-Noter-Access")) == "external":
        raise ApiError("请在页笺桌面窗口中配置同步。", 403)
    client = server.note_sync
    body = handler._body_json(4 * 1024 * 1024) if mutation else None
    if mutation and not isinstance(body, dict):
        raise ApiError("同步请求格式无效。")
    try:
        if path == "/api/sync/settings":
            value = client.settings(body)
        elif path == "/api/sync/token" and mutation:
            if server.reader_role(handler.headers.get("X-Pdf-Noter-Access")) != "desktop":
                raise ApiError("仅页笺桌面主窗口可以查看已保存的令牌。", 403)
            cfg = client.store.config()
            if (not cfg["experimental"] or not cfg["url"] or body != {"url":cfg["url"]}):
                raise ApiError("请先保存当前远端地址和令牌。", 409)
            token = client.store.token(cfg["url"])
            if not token:
                raise ApiError("该远端还没有已保存的令牌。", 404)
            value = {"token":token}
        elif path == "/api/sync/devices":
            from note_sync_devices import devices
            value = devices(client, mutation)
        elif path == "/api/sync/transfers" and not mutation:
            value = client.transfers(names=parse_qs(urlsplit(handler.path).query).get("names")==["1"])
        elif path == "/api/sync/reconnect" and mutation:
            value = client.reconnect(body)
        elif path == "/api/sync/tree" and mutation:
            value = client.remote_tree(body)
        elif path == "/api/sync/download" and mutation:
            value = client.download(body)
        elif path == "/api/sync/locate" and mutation:
            value = _locate(server, body)
        elif not mutation and re.fullmatch(r"/api/sync/jobs/[A-Za-z0-9_-]{1,80}", path):
            value = client.job(path.rsplit("/", 1)[1])
        else:
            match = re.fullmatch(r"/api/documents/([a-f0-9]{64})/sync/(binding|status|action|decision|finish|adopt|detail)", path)
            if not match:
                raise ApiError("同步操作不存在。", 404)
            doc_id, method = match.groups()
            if method == "status" and not mutation:
                if parse_qs(urlsplit(handler.path).query).get("open") == ["1"]:
                    client.binding(doc_id, server.backend.original_file_path(doc_id))
                value = client.status(doc_id)
            elif method == "binding":
                value = client.binding(doc_id, server.backend.original_file_path(doc_id), body)
            elif method == "decision" and mutation:
                value = client.decide(doc_id, body)
            elif method == "detail" and mutation:
                from note_sync_devices import object_detail
                value = object_detail(client, doc_id, body)
            elif method == "adopt" and mutation:
                value = client.adopt_download(doc_id, server.backend.original_file_path(doc_id), body.get("jobId"))
            elif method in ("action", "finish") and mutation:
                value = _operate(server, doc_id, method, body)
            else:
                raise ApiError("不支持此同步请求。", 405)
        return handler._json(value)
    except (SyncError, SidecarError) as error:
        raise ApiError(str(error), error.status) from error
    except (OSError, sqlite3.Error) as error:
        if isinstance(error, sqlite3.Error):
            message = "同步数据库暂时无法读写，请检查磁盘空间或文件占用。"
        elif isinstance(error, PermissionError):
            message = "无法读写同步文件，请检查文件占用或目录权限。"
        else:
            message = "本地同步文件读写失败，请检查磁盘空间和文件路径。"
        raise ApiError(message, 503) from error
    except ValueError as error:
        raise ApiError(str(error), 400) from error


def _locate(server, body):
    from pdf_backend import digest_file
    sha = body.get("sha256", "")
    settings = server.note_sync.settings()
    if not settings["experimental"] or not re.fullmatch(r"[0-9a-f]{64}", sha):
        raise ApiError("请检查原文签名和实验性同步设置。")
    backend = server.backend
    rows = backend._call(lambda: list(backend.db.execute(
        "SELECT id FROM documents WHERE fingerprint=? AND source_path IS NOT NULL ORDER BY last_opened_at DESC", (sha,))))
    for row in rows:
        doc_id = row[0]
        try:
            pdf = backend.original_file_path(doc_id)
            binding = server.note_sync.status(doc_id)["binding"]
            if binding["enabled"] and (binding["path"] != body.get("path") or binding["effectiveUrl"] != settings["url"]):
                continue
            if digest_file(pdf) == sha:
                return {"documentId": doc_id, "pdfPath": str(pdf)}
        except (ApiError, OSError):
            continue
    return {}


def _operate(server, doc_id, method, body):
    client, backend = server.note_sync, server.backend
    source = backend.original_file_path(doc_id)
    if method == "action" and body.get("action") != "apply":
        return client.action(doc_id, source, body)
    from note_sync_snapshot import refresh_backend
    with server.sync_write_locks[int(doc_id[:2], 16) % 64]:
        def release_handles():
            row = backend._row(doc_id)
            backend._evict_document(doc_id)
            return row["fingerprint"]
        # Ordinary pulls only replace the notes ZIP. Do not discard the entire
        # document's decoded tiles, pages and native file handle on each attempt.
        previous = backend._call(lambda:backend._row(doc_id)["fingerprint"])
        operation = client.finish if method == "finish" else client.action
        value = operation(doc_id, source, body, before_pdf_change=lambda:backend._call(release_handles))
        if value.get("pdfChanged"):
            refresh_backend(backend, doc_id, previous, value["sha256"])
            (backend.root / "note-sync-index" / (doc_id + ".json")).unlink(missing_ok=True)
        return value


def recover_indexes(backend):
    """Finish an interrupted OCR replacement before this reader starts accepting requests."""
    from note_sync_apply import recover_apply
    from note_sync_snapshot import refresh_backend
    from pdf_backend import digest_file
    for marker in (backend.root / "note-sync-index").glob("*.json"):
        try:
            receipt = json.loads(marker.read_bytes())
            doc_id = receipt["documentId"]
            if not re.fullmatch(r"[a-f0-9]{64}", doc_id) or marker.stem != doc_id:
                continue
            source = backend.original_file_path(doc_id)
            if source.resolve() != Path(receipt["path"]).resolve():
                continue
            recover_apply(source, lineage_root=backend.root)
            actual = digest_file(source)
            if actual == receipt["expectedSha"]:
                refresh_backend(backend, doc_id, receipt["previousSha"], actual)
            elif actual != receipt["previousSha"]:
                continue
            marker.unlink()
        except (KeyError, TypeError, ValueError, OSError, ApiError):
            print("Pending PDF sync recovery: " + marker.stem, file=sys.stderr)
