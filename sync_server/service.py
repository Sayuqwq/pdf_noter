"""Authenticated Git Smart HTTP for PDF Noter. Run with the installed systemd unit."""

import argparse
from contextlib import closing
import hashlib
import hmac
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import threading
from urllib.parse import parse_qs, urlsplit

if __package__:
    from .storage import Catalog, SHA, SyncError, UsbStore, note_path, repository
else:
    from storage import Catalog, SHA, SyncError, UsbStore, note_path, repository


HERE = Path(__file__).resolve().parent
GIT_ROUTE = re.compile(r"/git/([0-9a-f]{64})\.git/(info/refs|git-upload-pack|git-receive-pack)")
DEVICE_PUSH = re.compile(rb"[0-9a-f]{4}([0-9a-f]{40}) ([0-9a-f]{40}) refs/heads/devices/"
                         rb"([0-9a-f-]{36})(?:\0|\n)")
SERVICES = ("git-upload-pack", "git-receive-pack")


class NoteHTTPServer(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, address, store, token_hash, max_push_bytes=8 * 1024**3):
        self.store = store
        if not SHA.fullmatch(token_hash):
            raise ValueError("Invalid token digest")
        self.token_hash = token_hash
        self.max_push_bytes = max_push_bytes
        self.slots = threading.BoundedSemaphore(6)
        super().__init__(address, Handler)


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    timeout = 120

    def log_request(self, code="-", size="-"):
        # Query strings contain personal note paths. Request bodies and credentials stay out of logs.
        sys.stderr.write("pdfnoter-sync %s %s\n" % (self.command, code))

    def json_out(self, status, body):
        data = json.dumps(body, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        self.send_response(status)
        if status == 401:
            self.send_header("WWW-Authenticate", 'Bearer realm="PDF Noter"')
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        self.dispatch()

    def do_POST(self):
        self.dispatch()

    def dispatch(self):
        self.close_connection = True
        self.started = False
        auth = self.headers.get("Authorization", "")
        if not auth.startswith("Bearer ") or not hmac.compare_digest(
                hashlib.sha256(auth[7:].encode()).hexdigest(), self.server.token_hash):
            self.json_out(401, {"error": "Invalid sync token."})
            return
        if not self.server.slots.acquire(blocking=False):
            self.json_out(503, {"error": "The sync service is busy; retry shortly."})
            return
        try:
            route = urlsplit(self.path)
            if route.netloc or route.scheme or route.fragment:
                raise SyncError(400, "Invalid request target.")
            with self.server.store.open() as root:
                if route.path == "/api/devices" and not route.query:
                    self.device_request(root)
                    return
                if route.path == "/api/notes":
                    self.catalog_request(root, parse_qs(route.query, keep_blank_values=True))
                    return
                match = GIT_ROUTE.fullmatch(route.path)
                if not match:
                    raise SyncError(404, "Unknown endpoint.")
                with closing(Catalog(root)) as catalog:
                    row = catalog.lookup(match[1], by_id=True)
                if row is None:
                    raise SyncError(404, "Note not found.")
                self.git_request(root, repository(root, row[1]), match[2], route.query)
        except (BrokenPipeError, ConnectionResetError):
            pass
        except SyncError as error:
            if not self.started:
                self.json_out(error.status, {"error": str(error)})
        except (ValueError, UnicodeError, TypeError):
            if not self.started:
                self.json_out(400, {"error": "Malformed request."})
        except (OSError, sqlite3.Error, subprocess.SubprocessError, KeyError) as error:
            sys.stderr.write("pdfnoter-sync storage error: %s\n" % type(error).__name__)
            if not self.started:
                self.json_out(503, {"error": "USB storage or Git is temporarily unavailable."})
        finally:
            self.server.slots.release()

    def device_request(self, root):
        device = alias = None
        if self.command == "POST":
            with tempfile.SpooledTemporaryFile(max_size=4096) as body:
                self.request_body(body, 4096)
                body.seek(0)
                data = json.load(body)
            if not isinstance(data, dict) or set(data) != {"deviceId", "alias"} or not data["deviceId"]:
                raise SyncError(400, "Supply a device ID and alias.")
            device, alias = data["deviceId"], data["alias"]
        with closing(Catalog(root)) as catalog:
            self.json_out(200, catalog.devices(self.server.token_hash, device, alias))

    def catalog_request(self, root, query):
        with closing(Catalog(root)) as catalog:
            if self.command == "GET" and not query:
                self.json_out(200, {"notes": catalog.list()})
            elif self.command == "GET" and set(query) == {"path"} and len(query["path"]) == 1:
                self.json_out(200, catalog.describe(catalog.lookup(note_path(query["path"][0]))))
            elif self.command == "POST" and not query:
                with tempfile.SpooledTemporaryFile(max_size=16384) as body:
                    self.request_body(body, 16384)
                    body.seek(0)
                    data = json.load(body)
                if not isinstance(data, dict) or set(data) != {"path", "sha256"}:
                    raise SyncError(400, "Supply path and sha256.")
                status, row = catalog.register(data["path"], data["sha256"])
                self.json_out(status, row)
            else:
                raise SyncError(400, "Invalid notes query.")

    def copy_exact(self, stream, length):
        while length:
            data = self.rfile.read(min(length, 256 * 1024))
            if not data:
                raise SyncError(400, "Incomplete request body.")
            stream.write(data)
            length -= len(data)

    def request_body(self, stream, limit):
        encoding = self.headers.get("Transfer-Encoding", "").lower()
        lengths = self.headers.get_all("Content-Length", [])
        if not encoding and len(lengths) == 1 and re.fullmatch("[0-9]+", lengths[0]):
            size = int(lengths[0])
            if size > limit:
                raise SyncError(413, "Request exceeds the configured transfer limit.")
            self.copy_exact(stream, size)
            return size
        if encoding != "chunked" or lengths:
            raise SyncError(400, "Supply a content length or chunked transfer encoding.")
        total = 0
        while True:
            line = self.rfile.readline(256)
            if not re.fullmatch(rb"[0-9a-fA-F]{1,16}(?:;[^\r\n]*)?\r\n", line):
                raise SyncError(400, "Malformed transfer chunk.")
            size = int(line.split(b";", 1)[0], 16)
            if size == 0:
                if self.rfile.readline(3) != b"\r\n":
                    raise SyncError(400, "Unexpected transfer trailer.")
                return total
            total += size
            if total > limit:
                raise SyncError(413, "Request exceeds the configured transfer limit.")
            self.copy_exact(stream, size)
            if self.rfile.read(2) != b"\r\n":
                raise SyncError(400, "Truncated transfer chunk.")

    def git_request(self, root, repo, suffix, query):
        is_discovery = suffix == "info/refs"
        if is_discovery:
            if self.command != "GET" or query not in ["service=" + s for s in SERVICES]:
                raise SyncError(400, "Invalid Git service discovery.")
        elif self.command != "POST" or query or self.headers.get_content_type() != "application/x-" + suffix + "-request":
            raise SyncError(400, "Invalid Git RPC.")
        if not repo.is_dir():
            raise SyncError(503, "The registered USB repository is unavailable.")
        env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
        env.update(GIT_PROJECT_ROOT=str(repo.parent), GIT_HTTP_EXPORT_ALL="1", REMOTE_USER="pdfnoter",
                   REMOTE_ADDR=self.client_address[0], REQUEST_METHOD=self.command, QUERY_STRING=query,
                   PATH_INFO="/repo.git/" + suffix, CONTENT_TYPE=self.headers.get("Content-Type", ""),
                   PDFNOTER_SYNC_PYTHON=sys.executable, PDFNOTER_SYNC_HOOK=str(HERE / "pre_receive.py"))
        version = self.headers.get("Git-Protocol", "")
        if version in ("version=1", "version=2"):
            env["GIT_PROTOCOL"] = version
        encoding = self.headers.get("Content-Encoding", "")
        if encoding:
            if encoding != "gzip":
                raise SyncError(415, "Unsupported content encoding.")
            env["HTTP_CONTENT_ENCODING"] = encoding
        # Spool once on the USB. git-http-backend accepts a known content length, including input
        # that arrived chunked. Stream the potentially much larger fetch result straight to the peer.
        with tempfile.SpooledTemporaryFile(max_size=256 * 1024, dir=root) as body:
            if not is_discovery:
                env["CONTENT_LENGTH"] = str(self.request_body(body, self.server.max_push_bytes))
                body.seek(0)
            command = ["git", "-c", "core.hooksPath=" + (HERE / "hooks").as_posix(), "http-backend"]
            with subprocess.Popen(command, env=env, stdin=body if not is_discovery else subprocess.DEVNULL,
                                  stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as child:
                try:
                    self.response_root = root
                    self.git_response(child)
                finally:
                    if child.poll() is None:
                        child.terminate()
            # Read only after Git has consumed stdin. A buffered lookahead before
            # spawning Git can leave the inherited file descriptor past byte zero.
            if suffix == "git-receive-pack" and not encoding and child.returncode == 0:
                body.seek(0)
                incoming = DEVICE_PUSH.match(body.read(192))
                if incoming:
                    self.record_device_push(root, repo, incoming)

    def record_device_push(self, root, repo, incoming):
        old, new, key = (p.decode("ascii") for p in incoming.groups())
        if old == new:
            return
        # A 200 response may still be a rejected push. Check the resulting ref
        # and the author's embedded UUID before assigning a number.
        ref = "refs/heads/devices/" + key
        result = subprocess.run(["git", "-C", str(repo), "for-each-ref",
                                 "--format=%(objectname)%00%(authoremail)%00%(authorname)", ref],
                                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        fields = result.stdout.decode("utf-8", "replace").strip().split("\0")
        if (result.returncode or len(fields) != 3 or fields[0] != new
                or fields[1] != "<" + key + "@pdfnoter.invalid>"):
            return
        try:
            with closing(Catalog(root)) as catalog:
                catalog.devices(self.server.token_hash, key, fields[2], push=True)
        except (SyncError, ValueError):
            # A non-reader Git author cannot invalidate an already accepted update.
            pass

    def git_response(self, child):
        headers = []
        status = 200
        for _ in range(32):
            line = child.stdout.readline(8192)
            if line in (b"\r\n", b"\n"):
                break
            if not line or b":" not in line or not line.endswith(b"\n"):
                raise SyncError(502, "Git returned invalid response headers.")
            name, value = line.decode("latin1").strip().split(":", 1)
            value = value.strip()
            if name.lower() == "status":
                status = int(value.split()[0])
            elif name.lower() in ("content-type", "content-length", "cache-control", "expires", "pragma"):
                headers.append((name, value))
        else:
            raise SyncError(502, "Too many Git response headers.")
        # Only clients requesting a measured response pay for the temporary
        # spool. Older Git clients continue to stream directly as before.
        measured = (status==200 and self.command=="POST" and
                    self.headers.get("X-PDFNoter-Measure")=="1" and
                    not any(k.lower()=="content-length" for k,_ in headers))
        with tempfile.SpooledTemporaryFile(max_size=2*1024**2,dir=self.response_root) as spool:
            source=child.stdout
            if measured:
                while block:=child.stdout.read(256*1024):
                    if spool.tell()+len(block)>16*1024**3:
                        raise SyncError(413,"Git response exceeds the transfer limit.")
                    spool.write(block)
                if child.wait()!=0:
                    raise SyncError(502,"Git did not finish preparing the response.")
                headers.append(("Content-Length",str(spool.tell())))
                spool.seek(0)
                source=spool
            self.started = True
            self.send_response(status)
            for name, value in headers:
                self.send_header(name, value)
            self.send_header("Connection", "close")
            self.end_headers()
            shutil.copyfileobj(source, self.wfile, length=256 * 1024)
            child.wait()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", required=True)
    args = parser.parse_args()
    config = json.loads(Path(args.config).read_bytes())
    with NoteHTTPServer((config["listen"], config["port"]), UsbStore(config["mount"], config["uuid"]),
                        config["tokenSha256"], config.get("maxPushBytes", 8 * 1024**3)) as server:
        server.serve_forever()


if __name__ == "__main__":
    main()
