"""Loopback-only HTTP bridge for PDF Noter. Run: python server.py"""
import argparse
from contextlib import nullcontext
import hmac
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import mimetypes
import os
from pathlib import Path
import re
import select
import secrets
import shutil
import socket
import subprocess
import sys
import threading
import tempfile
import time
import zipfile
from urllib.parse import parse_qs, quote, unquote, urlsplit

from pdf_backend import ApiError, PdfBackend, RequestCancelled
from shell_open import ShellOpenError, ShellOpenInbox, ticket
from ai_bridge import AiBridge
from sidecar import SIDECAR_VERSION


# The sandboxed diagram frame has an opaque origin and loads only these bundled files.
FLOWCHART_ASSETS = frozenset((
    "/vendor/flowcharts/flowchart-renderer.css",
    "/vendor/flowcharts/flowchart-renderer.js",
    "/vendor/flowcharts/vendor/mermaid.tiny.js",
    "/vendor/flowcharts/vendor/mermaid-elk.js",
))


class LocalServer(ThreadingHTTPServer):
    daemon_threads = False
    allow_reuse_address = True

    def __init__(self, address, backend, web_root, owner_token=None, instance_id=None, owner_pid=None):
        self.backend = backend
        self.owner_token = owner_token
        self.instance_id = instance_id
        self.owner_pid = owner_pid
        self.desktop_access = ticket(owner_token, "desktop-input") if owner_token and owner_pid and instance_id else None
        self.linux_desktop = sys.platform.startswith("linux") and bool(self.desktop_access)
        # A script that starts its own service may provision its client before navigation.
        # The desktop always issues fresh, separate credentials on each launch.
        supplied = os.environ.get("PDF_NOTER_AUTOMATION_TOKEN", "") if not self.desktop_access else ""
        self.automation_access = supplied if re.fullmatch(r"[0-9a-f]{64}", supplied) else secrets.token_hex(32)
        self.picker_lock = threading.Lock()
        self.resize_motion_lock = threading.Lock()
        self.shutdown_requested = threading.Event()
        from pdf_open import PdfOpens
        self.pdf_opens = PdfOpens(backend.root, self.shutdown_requested)
        self.shell_open = ShellOpenInbox(owner_token if owner_pid and instance_id else None)
        from bookx_jobs import BookxJobs
        self.bookx = BookxJobs(backend)
        from search_jobs import SearchJobs
        self.searches = SearchJobs(backend)
        from picker_worker import PickerBroker
        self.picker_broker = PickerBroker(backend.root)
        from native_fullscreen import FullscreenController
        self.fullscreen = FullscreenController(self.picker_owner, self.picker_lock)
        self.web_root = Path(web_root).resolve()
        from translation_jobs import TranslationJobs
        self.translations = TranslationJobs(backend)
        self.ocr = None
        self.updates = None
        if not self.linux_desktop:
            from ocr_jobs import OcrJobs
            from release_updates import ReleaseUpdates
            self.ocr = OcrJobs(backend,self.translations)
            self.updates = ReleaseUpdates(backend.root, desktop=bool(self.desktop_access))
        self.ai = AiBridge(backend, self.web_root, owner_token if owner_pid and instance_id else None,
                           self.translations)
        from note_sync_client import NoteSyncClient
        from note_sync_snapshot import use_pdf_executor
        from note_sync_routes import recover_indexes
        with use_pdf_executor(backend._call):
            recover_indexes(backend)
        self.note_sync = NoteSyncClient(backend.root)
        if os.name == "nt" and self.desktop_access and getattr(sys, "frozen", False):
            from note_sync_worker import start_desktop_worker
            start_desktop_worker(self.note_sync,self.shutdown_requested)
        self.sync_write_locks = [threading.RLock() for _ in range(64)]
        self.ai.sync_locked = self.note_sync.is_locked
        from agent_setup import AgentSetup
        self.ai.setup = AgentSetup(backend.root, self.web_root)
        self.translations.resolve_handle = self.ai.session
        self.connections = threading.BoundedSemaphore(32)
        super().__init__(address, Handler)
        from interaction_diagnostics import InteractionDiagnostics
        self.diagnostics = None
        if self.desktop_access:
            probe = desktop_probe = None
            if os.name == "nt":
                from native_windows import create_pan_probe, desktop_frame_probe
                def diagnostics_owner():
                    try:
                        return self.picker_owner()
                    except ApiError:
                        return None
                probe = create_pan_probe(diagnostics_owner)
                desktop_probe = desktop_frame_probe()
            self.diagnostics = InteractionDiagnostics(backend.root, backend.worker_stall, probe, desktop_probe)
        if not self.linux_desktop:
            self.picker_broker.prewarm()

    def reader_role(self, credential):
        if isinstance(credential, str) and credential.isascii():
            if self.desktop_access and hmac.compare_digest(credential, self.desktop_access):
                return "desktop"
            if hmac.compare_digest(credential, self.automation_access):
                return "automation"
        return "external"

    def server_close(self):
        self.shutdown_requested.set()
        if self.diagnostics:
            self.diagnostics.close()
        self.ai.close()
        if self.updates is not None:
            self.updates.close()
        if self.ocr is not None:
            self.ocr.close()
        self.translations.close()
        self.shell_open.close()
        self.searches.close()
        self.picker_broker.close()
        self.fullscreen.close()
        self.bookx.close()
        super().server_close()

    def process_request(self, request, client_address):
        if not self.connections.acquire(blocking=False):
            try:
                request.sendall(b"HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n")
            except (ConnectionError, socket.timeout):
                pass
            finally:
                self.shutdown_request(request)
            return
        try:
            super().process_request(request, client_address)
        except Exception:
            self.connections.release()
            raise

    def process_request_thread(self, request, client_address):
        try:
            super().process_request_thread(request, client_address)
        finally:
            self.connections.release()

    def picker_owner(self):
        if os.name != "nt" or not self.owner_pid or not self.instance_id:
            return None
        import native_windows
        try:
            runtime = json.loads((self.backend.root / "server-runtime.json").read_text(encoding="utf-8"))
            if (runtime.get("pid") != os.getpid() or runtime.get("ownerPID") != self.owner_pid or
                    runtime.get("instanceId") != self.instance_id or type(runtime.get("browserPID")) is not int):
                raise ValueError()
            browser_pid = runtime["browserPID"]
            hwnd = native_windows.browser_owner(self.owner_pid, browser_pid)
            if not hwnd:
                raise ValueError()
            return hwnd, browser_pid, native_windows.window_process(hwnd), bool(native_windows.user.IsWindowEnabled(hwnd))
        except (OSError, ValueError, TypeError):
            raise ApiError("无法找到本程序的浏览器窗口，请重试。", 503)


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "PDFNoter/1"
    MAX_UPLOAD = 1024 * 1024 * 1024
    MAX_JSON = 16 * 1024 * 1024
    MAX_ASSET = 48 * 1024 * 1024

    def setup(self):
        super().setup()
        self.connection.settimeout(60)

    def handle(self):
        try:
            super().handle()
        except (ConnectionError, socket.timeout):
            # Includes Windows WSAECONNABORTED (10053), resets during request
            # parsing, and disconnects while writing an error response.
            self.close_connection = True

    def log_message(self, pattern, *args):
        # Request paths may contain document names; keep logs succinct and free of them.
        pass

    def _request_disconnected(self):
        try:
            readable, _, _ = select.select([self.connection], [], [], 0)
            return bool(readable) and not self.connection.recv(1, socket.MSG_PEEK)
        except (OSError, ValueError):
            return True

    def _check_local(self, mutation=False):
        port = self.server.server_port
        allowed = {"127.0.0.1:%d" % port, "localhost:%d" % port}
        if self.headers.get("Host", "").lower() not in allowed:
            raise ApiError("Invalid local Host header", 403)
        origin = self.headers.get("Origin")
        if origin and origin not in {"http://" + host for host in allowed}:
            if mutation or origin != "null" or urlsplit(self.path).path not in FLOWCHART_ASSETS:
                raise ApiError("Cross-site requests are not allowed", 403)
        if mutation and self.headers.get("X-Pdf-Noter") != "1":
            raise ApiError("Missing X-Pdf-Noter: 1 header", 403)
        if mutation and (origin or self.headers.get("Sec-Fetch-Mode")):
            role = self.server.reader_role(self.headers.get("X-Pdf-Noter-Access"))
            if role == "external":
                raise ApiError("此浏览器仅供自动化使用，请在页笺桌面主窗口操作。", 403)
            if (role == "automation" and self.server.desktop_access and
                    urlsplit(self.path).path in {"/api/window/fullscreen", "/api/pick"}):
                raise ApiError("此操作需要页笺桌面主窗口。", 403)

    def _headers(self, status, content_type, length, disposition=None):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(length))
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        path = urlsplit(self.path).path
        self.send_header("Cross-Origin-Resource-Policy", "cross-origin" if path in FLOWCHART_ASSETS else "same-origin")
        if content_type == "image/svg+xml":
            self.send_header("Content-Security-Policy", "sandbox; default-src 'none'; style-src 'unsafe-inline'")
        if path == "/vendor/flowcharts/flowchart-renderer.html":
            self.send_header("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'none'; img-src 'none'; font-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'")
        self.send_header("Cache-Control", "no-store")
        if disposition:
            self.send_header("Content-Disposition", disposition)
        self.end_headers()

    def _json(self, data, status=200):
        body = json.dumps(data, ensure_ascii=False, allow_nan=False).encode("utf-8")
        self._headers(status, "application/json; charset=utf-8", len(body))
        self.wfile.write(body)

    def _file(self, path, content_type, disposition=None):
        with open(path, "rb") as source:
            self._headers(200, content_type, Path(path).stat().st_size, disposition)
            shutil.copyfileobj(source, self.wfile, 256 * 1024)

    def _length(self, limit):
        if self.headers.get("Transfer-Encoding"):
            raise ApiError("Chunked request bodies are not supported")
        value = self.headers.get("Content-Length")
        if value is None or not re.fullmatch(r"[0-9]+", value):
            raise ApiError("A valid Content-Length header is required", 411)
        length = int(value)
        if length > limit:
            raise ApiError("Upload exceeds this endpoint's size limit", 413)
        return length

    def _upload(self, limit, document=False):
        remaining = self._length(limit)
        if remaining == 0:
            raise ApiError("The upload is empty")
        uploaded = self.server.backend.begin_document_upload() if document else None
        path = uploaded.path if uploaded is not None else self.server.backend.new_temp()
        try:
            target = uploaded if uploaded is not None else open(path, "wb")
            try:
                while remaining:
                    block = self.rfile.read(min(256 * 1024, remaining))
                    if not block:
                        raise ApiError("The upload ended before Content-Length bytes arrived")
                    target.write(block)
                    remaining -= len(block)
            finally:
                if uploaded is not None:
                    uploaded.seal()
                else:
                    target.close()
            return uploaded if uploaded is not None else path
        except Exception:
            path.unlink(missing_ok=True)
            raise

    def _body_json(self, max_bytes=None):
        length = self._length(self.MAX_JSON if max_bytes is None else max_bytes)
        body = self.rfile.read(length)
        if len(body) != length:
            raise ApiError("Request body ended early")
        try:
            result = json.loads(body.decode("utf-8"))
            if not isinstance(result, dict):
                raise ValueError()
            return result
        except (ValueError, UnicodeError):
            raise ApiError("Request body must be a JSON object encoded in UTF-8")

    def _run(self, mutation):
        try:
            self._check_local(mutation)
            self._route(mutation)
        except (ApiError, ShellOpenError) as error:
            self.close_connection = True
            self._json({"error": str(error)}, error.status)
        except (RequestCancelled, ConnectionError, socket.timeout):
            self.close_connection = True
        except Exception:
            self.close_connection = True
            self._json({"error": "The local service could not complete this request"}, 500)

    def do_GET(self):
        self._run(False)

    def do_POST(self):
        self._run(True)

    def _page_resource(self, resource, index, kind, query):
        backend = self.server.backend
        if kind == "links":
            return self._json(backend.links(resource, index, _cancel_check=self._request_disconnected))
        if kind == "text":
            return self._json(backend.text(resource, index, _cancel_check=self._request_disconnected))
        try:
            values = [float(query.get(key, [default])[0]) for key, default in
                      [("scale", "1"), ("x", "0"), ("y", "0"), ("w", "595"), ("h", "400")]]
        except (ValueError, OverflowError):
            raise ApiError("Tile parameters must be numeric")
        png = backend.tile(resource, index, *values, _cancel_check=self._request_disconnected)
        self._headers(200, "image/png", len(png))
        return self.wfile.write(png)

    def _route(self, mutation):
        backend = self.server.backend
        parsed = urlsplit(self.path)
        path = unquote(parsed.path)
        if path.startswith("/api/sync/") or re.fullmatch(r"/api/documents/[a-f0-9]{64}/sync/[^/]+", path):
            from note_sync_routes import route
            from note_sync_snapshot import use_pdf_executor
            with use_pdf_executor(backend._call):
                return route(self, path, mutation)
        write = re.fullmatch(r"/api/documents/([a-f0-9]{64})/(?:annotations|rename|ocr/(?:start|resume|publish)|translations/(?:prepare|import))", path)
        if mutation and write:
            document_id = write[1]
            lock = self.server.sync_write_locks[int(document_id[:2], 16) % 64]
            with lock:
                if self.server.note_sync.is_locked(document_id):
                    raise ApiError("此笔记有同步冲突，请先完成合并。", 423)
                return self._reader_route(mutation, backend, parsed, path)
        return self._reader_route(mutation, backend, parsed, path)

    def _reader_route(self, mutation, backend, parsed, path):
        query = parse_qs(parsed.query)
        load = re.fullmatch(r"/api/open/([a-f0-9]{32})(/cancel)?", path)
        if load and bool(load[2]) == mutation:
            if mutation:
                self._body_json()
            return self._json(self.server.pdf_opens.status(load[1], cancel=mutation))
        if self.server.linux_desktop:
            if path.startswith("/api/updates/") or re.fullmatch(r"/api/(?:ocr/.*|documents/[a-f0-9]{64}/ocr(?:/.*)?)", path):
                raise ApiError("Linux 版暂不提供此功能。", 501)
        if not mutation:
            if path == "/api/window/access":
                return self._json({"role": self.server.reader_role(self.headers.get("X-Pdf-Noter-Access"))})
            if path == "/api/window/fullscreen":
                return self._json(self.server.fullscreen.state())
            if path == "/api/health":
                result = backend.health()
                result["clipboardFilesVersion"] = 1
                result["translationTransferVersion"] = 1
                result["desktopInputVersion"] = 1
                result["interactionDiagnosticsVersion"] = 2
                if self.server.instance_id:
                    result["instanceId"] = self.server.instance_id
                return self._json(result)
            if path == "/api/documents":
                return self._json(backend.list_documents())
            if path == "/api/preferences":
                return self._json(backend.preferences())
            match = re.fullmatch(r"/api/documents/([a-f0-9]{64})/ocr", path)
            if match:
                return self._json(self.server.ocr.snapshot(match[1],query.get("handle",[""])[0]))
            match = re.fullmatch(r"/api/documents/([a-f0-9]{64})/translations(?:/jobs/([a-f0-9]{32}))?", path)
            if match:
                if not match[2]:
                    return self._json(self.server.translations.catalog(match[1]))
                offset = query.get("offset", ["0"])
                if len(offset) != 1 or not re.fullmatch(r"[0-9]{1,9}", offset[0]):
                    raise ApiError("Invalid translation report offset")
                supplement = query.get('supplementPage')
                if supplement is not None and (len(supplement)!=1 or not re.fullmatch(r'[1-9][0-9]{0,8}',supplement[0])):
                    raise ApiError('Invalid supplement page')
                return self._json(self.server.translations.details(match[1],match[2],int(offset[0]),int(supplement[0]) if supplement else None))
            match = re.fullmatch(r"/api/documents/([a-f0-9]{64})/translations/([a-f0-9]{32})/exports/([a-f0-9]{32})(/file)?", path)
            if match:
                exports = self.server.translations.exports
                if not match[4]:
                    return self._json(exports.status(*match.groups()[:3]))
                with exports.download(*match.groups()[:3]) as (file, name):
                    return self._file(file, "application/pdf", "attachment; filename*=UTF-8''" + quote(name, safe=""))
            match = re.fullmatch(r"/api/searches/([a-f0-9]{32})", path)
            if match:
                offsets = query.get("after", ["0"])
                if len(offsets) != 1 or not re.fullmatch(r"[0-9]{1,9}", offsets[0]):
                    raise ApiError("Invalid search offset")
                return self._json(self.server.searches.snapshot(match[1], int(offsets[0])))
            match = re.fullmatch(r"/api/bookx/imports/([a-f0-9]{32})(?:/entries/([a-f0-9]{32}))?", path)
            if match:
                return self._json(self.server.bookx.result(match[1], match[2]) if match[2]
                                  else self.server.bookx.snapshot(match[1]))
            match = re.fullmatch(r"/api/documents/([a-f0-9]{64})/file-receipts/([a-f0-9]{32})", path)
            if match:
                source, request = match.groups()
                def check_receipt():
                    row = backend.db.execute("SELECT result FROM file_receipts WHERE source=? AND request=?", (source,request)).fetchone()
                    return {"document":backend._document(row[0]) if row else None}
                return self._json(backend._call(check_receipt))
            match = re.fullmatch(r"/api/documents/([a-f0-9]{64})/draft", path)
            if match:
                return self._json(backend.drafts(match[1]))
            match = re.fullmatch(r"/api/documents/([a-f0-9]{64})/outline", path)
            if match:
                return self._json(backend.outline(match[1]))
            match = re.fullmatch(r"/api/documents/([a-f0-9]{64})/cover", path)
            if match:
                image = self.server.pdf_opens.run(secrets.token_hex(16), {"cover": match[1]}, self._request_disconnected)
                self._headers(200, "image/png", len(image))
                self.wfile.write(image)
                return
            match = re.fullmatch(r"/api/documents/([a-f0-9]{64})(?:/(file|export|(?:translations/([a-f0-9]{32})/)?page/([0-9]+)/(text|tile|layout|links)))?", path)
            if match:
                document_id, action, revision, page_index, kind = match.groups()
                if not action:
                    return self._json(backend.document(document_id))
                if action == "file":
                    return self._file(backend.file_path(document_id), "application/pdf", 'inline; filename="document.pdf"')
                if action == "export":
                    export_path = backend.export(document_id)
                    try:
                        return self._file(export_path, "application/zip", 'attachment; filename="pdf-noter-backup.zip"')
                    finally:
                        export_path.unlink(missing_ok=True)
                if kind == 'layout':
                    if not revision:
                        raise ApiError('需要指定译本。',404)
                    status = self.server.translations.prepare_layout(document_id, revision, int(page_index))
                    return self._json({'state':status})
                # Destinations (including named ones) belong to the full edition.
                if revision and kind != 'links' and query.get('layout') == ['2']:
                    with self.server.translations.open_refined(document_id, revision, int(page_index)) as page_path:
                        return self._page_resource((document_id,revision,page_path), 0, kind, query)
                if revision:
                    with self.server.translations.open_variant(document_id, revision) as variant_path:
                        return self._page_resource((document_id, revision, variant_path), int(page_index), kind, query)
                return self._page_resource(document_id, int(page_index), kind, query)
            vector = re.fullmatch(r"/api/vector-assets/([a-f0-9]{64})", path)
            if vector:
                return self._file(backend.asset_path(vector[1], ".svg"), "image/svg+xml")
            match = re.fullmatch(r"/api/assets/([a-f0-9]{64})", path)
            if match:
                return self._file(backend.asset_path(match[1]), "image/png")
            if path.startswith("/api/"):
                raise ApiError("API endpoint not found", 404)
            relative = path.lstrip("/") or "index.html"
            candidate = (self.server.web_root / relative).resolve()
            try:
                candidate.relative_to(self.server.web_root)
            except ValueError:
                raise ApiError("Invalid static file path", 403)
            if not candidate.is_file():
                raise ApiError("File not found", 404)
            mime = mimetypes.guess_type(str(candidate))[0] or "application/octet-stream"
            if mime.startswith("text/") or mime in ("application/javascript", "application/json"):
                mime += "; charset=utf-8"
            return self._file(candidate, mime)
        if path.startswith(("/api/setup/", "/api/updates/")):
            role = self.server.reader_role(self.headers.get("X-Pdf-Noter-Access"))
            if role == "external" or (self.server.desktop_access and role != "desktop"):
                raise ApiError("此操作需要页笺桌面主窗口。", 403)
            action = path.rsplit("/", 1)[1]
            body = self._body_json(16384)
            if path.startswith("/api/setup/"):
                return self._json(self.server.ai.setup_window(action, body))
            if action == "restart":
                if body or role != "desktop" or not self.server.updates.status()["ready"]:
                    raise ApiError("没有就绪的桌面更新。", 409)
                import native_windows
                hwnd = self.server.picker_owner()[0]
                if not native_windows.user.PostMessageW(hwnd, 0x0010, 0, 0):
                    raise ApiError("无法请求正常关闭窗口。", 409)
                return self._json({"requested":True})
            return self._json(self.server.updates.command(action, body))
        if path == "/api/diagnostics/frame-stall":
            if os.name != "nt" or self.server.reader_role(self.headers.get("X-Pdf-Noter-Access")) != "desktop":
                raise ApiError("此操作需要页笺桌面主窗口。", 403)
            body = self._body_json(128)
            if body != {} and not (isinstance(body, dict) and set(body) == {"recovered"} and body["recovered"] is True):
                raise ApiError("无效的诊断事件")
            from browser_frame_probe import signal_stall
            signal_stall(self.server.instance_id, recovered=bool(body))
            return self._json({"accepted": True})
        if path == "/api/diagnostics/events":
            if self.server.reader_role(self.headers.get("X-Pdf-Noter-Access")) != "desktop" or not self.server.diagnostics:
                raise ApiError("此操作需要页笺桌面主窗口。", 403)
            batch = self._body_json(32768)
            if not self.server.diagnostics.submit(batch.get("events"), batch.get("stream"), batch.get("seq")):
                raise ApiError("无效的诊断事件")
            return self._json({"accepted": True})
        if path in ("/api/ai/call", "/api/ai/window/next", "/api/ai/window/result"):
            return self._json(self.server.ai.route(path[len("/api/ai/"):], self._body_json()))
        if path == "/api/window/file-drag-hover":
            if os.name != "nt" or self.server.reader_role(self.headers.get("X-Pdf-Noter-Access")) != "desktop":
                raise ApiError("此操作需要页笺桌面主窗口。", 403)
            from native_windows import file_drag_over_window
            owner = self.server.picker_owner()
            return self._json(bool(owner and file_drag_over_window(owner[0])))
        if path == "/api/window/resize-motion":
            if os.name != "nt" or self.server.reader_role(self.headers.get("X-Pdf-Noter-Access")) != "desktop":
                raise ApiError("此操作需要页笺桌面主窗口。", 403)
            direction = self._body_json(128).get("direction")
            if direction not in ("n", "ne", "e", "se", "s", "sw", "w", "nw"):
                raise ApiError("无效的拉伸方向")
            if not self.server.resize_motion_lock.acquire(timeout=.15):
                return self._json(None, 409)
            try:
                owner = self.server.picker_owner()
                from resize_motion import edge_motion
                stream = edge_motion(owner[0], direction, lambda: self.server.shutdown_requested.is_set() or self._request_disconnected())
                self.send_response(200)
                self.send_header("Content-Type", "application/x-ndjson")
                self.send_header("X-Content-Type-Options", "nosniff")
                self.send_header("Cache-Control", "no-store")
                self.send_header("Connection", "close")
                self.end_headers()
                self.close_connection = True
                try:
                    for sample in stream:
                        self.wfile.write((json.dumps(sample)+"\n").encode("ascii"))
                        self.wfile.flush()
                finally:
                    stream.close()
            finally:
                self.server.resize_motion_lock.release()
            return
        if path == "/api/window/open-files":
            return self._json(self.server.shell_open.publish(self._body_json()))
        if path == "/api/window/default-pdf":
            if self.server.reader_role(self.headers.get("X-Pdf-Noter-Access")) != "desktop":
                raise ApiError("请在页笺桌面主窗口设置默认 PDF 阅读器。", 403)
            body = self._body_json(256)
            if set(body) != {"confirmed"} or body["confirmed"] is not True:
                raise ApiError("请先确认是否打开 Windows 默认应用设置。")
            from native_windows import open_default_pdf_settings
            try:
                open_default_pdf_settings()
            except OSError as error:
                raise ApiError("无法打开 Windows 默认应用设置。" + str(error), 503) from error
            return self._json({"opened": True})
        if path == "/api/window/open-url":
            role = self.server.reader_role(self.headers.get("X-Pdf-Noter-Access"))
            if role == "external" or (self.server.desktop_access and role != "desktop"):
                raise ApiError("请在页笺桌面主窗口打开外部链接。", 403)
            body = self._body_json(96 * 1024)
            if set(body) != {"url"}:
                raise ApiError("打开外部链接需要一个网址。")
            prefs = backend.preferences()
            if not prefs["externalLinksEnabled"]:
                raise ApiError("已关闭外部链接。", 403)
            from external_links import open_browser_url
            try:
                open_browser_url(body["url"], prefs["externalLinkBrowser"])
            except ValueError as error:
                raise ApiError(str(error)) from error
            except OSError as error:
                raise ApiError("无法打开外部链接。" + str(error), 503) from error
            return self._json({"ok": True})
        if path == "/api/window/clipboard-images":
            from clipboard_files import import_files, read_file_list
            body = self._body_json(131072 if self.server.linux_desktop else 1024)
            if self.server.linux_desktop:
                if self.server.reader_role(self.headers.get("X-Pdf-Noter-Access")) != "desktop":
                    raise ApiError("此操作需要页笺桌面主窗口。", 403)
                paths = body.pop("paths", [])
                if not isinstance(paths,list) or len(paths)>2048 or not all(isinstance(p,str) and Path(p).is_absolute() for p in paths):
                    raise ApiError("无效的剪贴板路径。")
                paths = [Path(p) for p in paths]
            self.server.shell_open.authorize_clipboard(body)
            if not self.server.linux_desktop:
                paths = read_file_list(self.server.picker_owner)
            return self._json(import_files(backend, paths, self.MAX_ASSET, browser_preview=query.get('preview') == ['browser']))
        if path == "/api/window/open-files/next":
            return self._json(self.server.shell_open.receive(self._body_json()))
        if path == "/api/window/open-files/ack":
            return self._json(self.server.shell_open.acknowledge(self._body_json()))
        if path == "/api/window/fullscreen":
            body = self._body_json()
            if set(body) != {"enabled"} or type(body["enabled"]) is not bool:
                raise ApiError("Fullscreen requires only an enabled boolean")
            if self.server.shutdown_requested.is_set():
                raise ApiError("The local service is shutting down", 503)
            return self._json(self.server.fullscreen.set_enabled(body["enabled"]))
        if path == "/api/preferences":
            return self._json(backend.save_preferences(self._body_json()))
        if path == "/api/ocr/install":
            body = self._body_json(8192)
            if not isinstance(body.get("path"),str) or not Path(body["path"]).is_absolute() or Path(body["path"]).suffix.lower()!=".zip":
                raise ApiError("请选择离线 OCR 组件 ZIP。")
            try:
                return self._json(self.server.ocr.component.install(body["path"]))
            except (OSError, ValueError, KeyError, zipfile.BadZipFile) as error:
                raise ApiError("无法安装 OCR 组件：" + str(error)) from error
        match = re.fullmatch(r"/api/documents/([a-f0-9]{64})/ocr/(inspect|start|pause|resume|publish|ack|discard)", path)
        if match:
            return self._json(self.server.ocr.command(match[1],match[2],self._body_json(8192)))
        match = re.fullmatch(r"/api/documents/([a-f0-9]{64})/translations/import", path)
        if match:
            expected = query.get('replaceRevision', [None])
            if set(query) - {'replaceRevision'} or len(expected) != 1:
                raise ApiError("无效的译本导入参数。")
            # A published edition can contain an entire scanned book. Stream it
            # to the private temp directory without a smaller backup-file limit.
            uploaded = self._upload(shutil.disk_usage(backend.root / "tmp").free)
            try:
                return self._json(self.server.translations.import_edition(match[1], uploaded, expected[0]))
            finally:
                uploaded.unlink(missing_ok=True)
        match = re.fullmatch(r"/api/documents/([a-f0-9]{64})/translations/([a-f0-9]{32})/exports", path)
        if match:
            body = self._body_json(256)
            if body not in ({}, {'mode':'compact'}):
                raise ApiError("Invalid export parameters")
            return self._json(self.server.translations.exports.start(*match.groups(), mode=body.get('mode','export')))
        match = re.fullmatch(r"/api/documents/([a-f0-9]{64})/translations/(prepare|pause|cancel)", path)
        if match:
            body = self._body_json(8192)
            if match[2] == "cancel":
                if (set(body) != {"jobId", "handle"} or not all(isinstance(v, str) for v in body.values())
                        or not re.fullmatch("[a-f0-9]{32}", body["jobId"]) or len(body["handle"]) > 128):
                    raise ApiError("Invalid translation job")
                return self._json(self.server.translations.command(match[1], dict(body, action="cancel")))
            if match[2] == "pause":
                if set(body) != {"handle"} or not isinstance(body["handle"], str) or len(body["handle"]) > 128:
                    raise ApiError("Invalid translation session")
                self.server.translations.pause(match[1], body["handle"])
                return self._json({"ok": True})
            if (set(body) != {"sourceLanguage", "targetLanguage", "replace"}
                    or type(body["replace"]) is not bool):
                raise ApiError("Invalid translation configuration")
            return self._json(self.server.translations.create(match[1], body["sourceLanguage"],
                                                              body["targetLanguage"], body["replace"]))
        match = re.fullmatch(r"/api/documents/([a-f0-9]{64})/remove-recent", path)
        if match:
            if self._body_json(256) != {} or parsed.query:
                raise ApiError("Invalid recent document request")
            return self._json(backend.remove_from_recent(match[1]))
        match = re.fullmatch(r"/api/documents/([a-f0-9]{64})/reveal", path)
        if match:
            if self._body_json() or parsed.query:
                raise ApiError("定位 PDF 仅接受文档 ID 和空请求对象。")
            from native_windows import reveal_file
            try:
                reveal_file(backend.original_file_path(match[1]))
            except NotImplementedError as error:
                raise ApiError(str(error), 501) from error
            except OSError as error:
                raise ApiError("无法在资源管理器中选中这份 PDF，请确认文件仍在原处后重试。", 503) from error
            return self._json({"ok": True})
        match = re.fullmatch(r"/api/documents/([a-f0-9]{64})/search", path)
        if match:
            return self._json(self.server.searches.start(match[1], self._body_json()))
        match = re.fullmatch(r"/api/searches/([a-f0-9]{32})/cancel", path)
        if match:
            body = self._body_json()
            if body != {}:
                raise ApiError("Invalid cancel request")
            return self._json(self.server.searches.cancel(match[1]))
        if path == "/api/bookx/imports":
            return self._json(self.server.bookx.start(self._body_json().get("path")))
        match = re.fullmatch(r"/api/bookx/imports/([a-f0-9]{32})/(resolve|skip|cancel)", path)
        if match:
            body = self._body_json()
            if match[2] == "resolve":
                return self._json(self.server.bookx.resolve(match[1], body.get("entryId"), body.get("path")))
            if match[2] == "skip":
                return self._json(self.server.bookx.skip(match[1], body.get("entryId")))
            return self._json(self.server.bookx.cancel(match[1]))
        if path == "/api/pick":
            from picker_worker import KINDS, PickerError, PickerOwnerClosed, PickerTimeout
            received = time.perf_counter()
            body = self._body_json()
            kind, name = body.get("kind"), body.get("name", "")
            if kind in ("screen-color","choose-color") and self.server.reader_role(self.headers.get("X-Pdf-Noter-Access")) != "desktop":
                raise ApiError("请在页笺桌面主窗口取色。", 403)
            if kind not in KINDS or not isinstance(name, str) or len(name) > 1024:
                raise ApiError("Invalid file picker request")
            if not self.server.picker_lock.acquire(blocking=False):
                raise ApiError("文件选择器已打开。", 409)
            owner = None
            try:
                owner = self.server.picker_owner()
                owner_ms = (time.perf_counter() - received) * 1000
                def cancelled():
                    if self.server.shutdown_requested.is_set():
                        raise ApiError("本地服务正在关闭，文件选择已取消。", 503)
                    if self._request_disconnected():
                        raise RequestCancelled()
                    return False
                result = self.server.picker_broker.pick(kind, name, owner=owner,
                    launcher_pid=self.server.owner_pid, cancelled=cancelled)
                result["timing"]["serverOwnerMs"] = round(owner_ms, 2)
                result["timing"]["serverTotalMs"] = round((time.perf_counter() - received) * 1000, 2)
                return self._json(result)
            except PickerTimeout:
                raise ApiError("文件选择超时，请重新打开选择器。", 408)
            except PickerOwnerClosed:
                raise ApiError("浏览器窗口已关闭或身份失效，文件选择已取消。", 409)
            except (PickerError, OSError, ValueError):
                raise ApiError("无法启动本机文件选择器，请使用输入本地路径。", 503)
            finally:
                try:
                    if owner:
                        import native_windows
                        native_windows.restore_owner(owner[0], owner[2], owner[3])
                finally:
                    self.server.picker_lock.release()
        if path == "/api/shutdown":
            body = self._body_json()
            token = body.get("token")
            expected = self.server.owner_token
            if not expected or not isinstance(token, str) or not hmac.compare_digest(token, expected):
                raise ApiError("Invalid shutdown authorization", 403)
            self.close_connection = True
            self.server.shutdown_requested.set()
            self.server.ai.close()
            self.server.shell_open.close()
            self._json({"ok": True})
            threading.Thread(target=self.server.shutdown, daemon=True).start()
            return
        if path == "/api/open":
            body = self._body_json()
            if "recentId" in body:
                if ("loadId" not in body or not isinstance(body["recentId"], str)
                        or not re.fullmatch(r"[a-f0-9]{64}", body["recentId"])):
                    raise ApiError("Invalid document ID")
            elif not isinstance(body.get("path"), str) or not body["path"].strip():
                raise ApiError("PDF path is required")
            document_id = body.get("documentId")
            if document_id is not None and (not isinstance(document_id, str) or not re.fullmatch(r"[a-f0-9]{64}", document_id)):
                raise ApiError("Invalid document ID")
            if "loadId" in body:
                key = body["loadId"]
                if not isinstance(key, str) or not re.fullmatch(r"[a-f0-9]{32}", key):
                    raise ApiError("Invalid PDF load ID")
                fields = {k: body[k] for k in ("path", "documentId", "checkMoves", "recentId") if k in body}
                data = self.server.pdf_opens.run(key, fields, self._request_disconnected)
                self._headers(200, "application/json; charset=utf-8", len(data))
                self.wfile.write(data)
                return
            return self._json(backend.open_document(body["path"], legacy_id=document_id, check_moves=body.get("checkMoves") is True))
        match = re.fullmatch(r"/api/documents/([a-f0-9]{64})/(rename|save-copy)", path)
        if match:
            from document_files import change
            from ocr_jobs import BUSY
            from pdf_backend import DRAFT_MAX_BYTES
            doc, mode = match.groups()
            body = self._body_json(DRAFT_MAX_BYTES)
            request = body.get("request")
            if not isinstance(request,str) or not re.fullmatch(r"[a-f0-9]{32}",request):
                raise ApiError("缺少文件操作编号。")
            ocr, translations = self.server.ocr, self.server.translations
            with (ocr.lock if ocr else nullcontext()), translations.lock:
                if ((ocr and ocr.jobs.get(doc, {}).get("state") in BUSY) or doc in translations.imports
                        or (mode == 'rename' and doc in translations.running)):
                    raise ApiError("请先结束或暂停这份 PDF 的 OCR 或翻译任务。",409)
                result = backend._call(change,backend,doc,mode,body.get("destination"),body.get("revision"),
                                       body.get("annotations"),body.get("aiHistory"),request)
            return self._json(result)
        if path == "/api/restore":
            body = self._body_json()
            if any(not isinstance(body.get(key), str) or not body[key].strip() for key in ("path", "destination")):
                raise ApiError("Backup path and destination are required")
            return self._json(backend.import_backup(body["path"], body["destination"]))
        if path == "/api/demo":
            if self._length(self.MAX_JSON):
                self.rfile.read(int(self.headers["Content-Length"]))
            return self._json(backend.demo())
        match = re.fullmatch(r"/api/documents/([a-f0-9]{64})/draft/validate", path)
        if match:
            body = self._body_json()
            return self._json(backend.validate_draft(match[1], body.get("annotations"), body.get("version", SIDECAR_VERSION), body.get("aiHistory")))
        match = re.fullmatch(r"/api/documents/([a-f0-9]{64})/(visit|view|draft|card-width-checks)", path)
        if match:
            from pdf_backend import DRAFT_MAX_BYTES
            body = self._body_json(DRAFT_MAX_BYTES if match[2] == "draft" else None)
            if match[2] == "card-width-checks":
                return self._json(backend.card_width_checks(match[1], body.get("entries")))
            if match[2] == "visit":
                return self._json(backend.visit(match[1], body.get("cardDisplayVersion"), body.get("reopened", False)))
            if match[2] == "view":
                return self._json(backend.save_view(match[1], body.get("viewState")))
            return self._json(backend.save_drafts(match[1], body))
        match = re.fullmatch(r"/api/documents/([a-f0-9]{64})/annotations", path)
        if match:
            body = self._body_json()
            annotations, revision = body.get("annotations"), body.get("revision")
            role = self.server.reader_role(self.headers.get("X-Pdf-Noter-Access"))
            count = len(annotations) if isinstance(annotations, list) else 0
            local_edits = []
            try:
                result = backend.save_annotations(match[1], annotations, revision, body.get("aiHistory"),
                                                  local_edits=local_edits)
            except ApiError as error:
                if self.server.diagnostics:
                    self.server.diagnostics.save_result(match[1], role, revision, error.status, count)
                raise
            from note_sync_devices import remember_edits
            remember_edits(self.server.note_sync.store, match[1], local_edits, result["updatedAt"])
            if self.server.diagnostics:
                self.server.diagnostics.save_result(match[1], role, revision, 200, count)
            return self._json(result)
        if path in ("/api/documents", "/api/assets", "/api/import"):
            uploaded = self._upload(self.MAX_ASSET if path == "/api/assets" else self.MAX_UPLOAD,
                                    document=path == "/api/documents")
            try:
                if path == "/api/documents":
                    return self._json(backend.consume_uploaded_document(uploaded,
                                      query.get("name", ["Untitled.pdf"])[0]))
                if path == "/api/assets":
                    if self.headers.get_content_type() == "image/svg+xml":
                        return self._json(backend.add_vector(uploaded, browser_preview=query.get('preview') == ['browser']))
                    return self._json(backend.add_asset(uploaded))
                return self._json(backend.import_backup(uploaded))
            finally:
                if path == "/api/documents":
                    uploaded.cleanup()
                else:
                    uploaded.unlink(missing_ok=True)
        raise ApiError("API endpoint not found", 404)


def main(argv=None):
    parser = argparse.ArgumentParser(description="PDF Noter local reading workspace")
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--data-dir", default=str((Path(sys.executable).parent if getattr(sys, "frozen", False) else Path(__file__).parent) / "data"))
    parser.add_argument("--owner-token")
    parser.add_argument("--owner-pid", type=int)
    parser.add_argument("--instance-id")
    parser.add_argument("--startup-gate")
    arguments = parser.parse_args(argv)
    backend = PdfBackend(arguments.data_dir)
    server = LocalServer(("127.0.0.1", arguments.port), backend, Path(__file__).parent / "web", arguments.owner_token, arguments.instance_id, arguments.owner_pid)
    runtime_name = "server-runtime.json" if server.desktop_access else "automation-runtime-%d.json" % server.server_port
    runtime_path = Path(arguments.data_dir).resolve() / runtime_name
    runtime = {"url": "http://127.0.0.1:%d" % server.server_port, "port": server.server_port,
            "pid": os.getpid(), "ownerPID": arguments.owner_pid, "instanceId": arguments.instance_id,
                   "apiVersion": 14, "sidecarVersion": SIDECAR_VERSION, "automationToken": server.automation_access}
    try:
        temporary = None
        try:
            with tempfile.NamedTemporaryFile("w", encoding="utf-8", dir=runtime_path.parent,
                                             prefix=".server-runtime-", delete=False) as target:
                temporary = Path(target.name)
                json.dump(runtime, target)
                target.flush()
                os.fsync(target.fileno())
            os.replace(str(temporary), str(runtime_path))
        finally:
            if temporary is not None:
                temporary.unlink(missing_ok=True)
        if arguments.startup_gate:
            gate = Path(arguments.startup_gate)
            deadline = time.monotonic() + 60
            while not gate.exists():
                if time.monotonic() >= deadline:
                    return
                time.sleep(.05)
            gate.unlink(missing_ok=True)
        if sys.stdout is not None:
            print("PDF Noter: %s" % runtime["url"], flush=True)
        server.serve_forever(poll_interval=.25)
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
        backend.close()
        try:
            if json.loads(runtime_path.read_text(encoding="utf-8")).get("pid") == os.getpid():
                runtime_path.unlink(missing_ok=True)
        except (OSError, ValueError, AttributeError):
            pass


if __name__ == "__main__":
    main()
