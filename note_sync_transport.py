"""Length-aware smart HTTP for a single Git command and one fixed notes repository."""

from contextlib import contextmanager
import http.client
from http.server import BaseHTTPRequestHandler, HTTPServer
import secrets
import socket
import tempfile
import threading
from urllib.parse import urlsplit

from note_sync_git import RemoteIssue, SyncError, transport_error
from note_sync_progress import TransferRate

BLOCK = 64 * 1024
LIMIT = 16 * 1024**3


def request_body(handler, stream):
    """Determine the actual RPC payload size, including Git's chunked uploads."""
    encoded = handler.headers.get("Transfer-Encoding", "").lower()
    if encoded and encoded != "chunked":
        raise ValueError("unexpected transfer encoding")
    size = 0
    while True:
        if encoded:
            line = handler.rfile.readline(128)
            if not line.endswith(b"\r\n"):
                raise ValueError("invalid chunk")
            length = int(line.split(b";",1)[0].strip(),16)
        else:
            length = int(handler.headers["Content-Length"])
        if length<0 or length+size>LIMIT:
            raise ValueError("invalid request size")
        if not length:
            if encoded and handler.rfile.read(2)!=b"\r\n":
                raise ValueError("invalid trailer")
            break
        remaining = length
        while remaining:
            block = handler.rfile.read(min(remaining,BLOCK))
            if not block:
                raise ConnectionError("incomplete local Git request")
            stream.write(block)
            remaining -= len(block)
        size += length
        if not encoded:
            break
        if handler.rfile.read(2)!=b"\r\n":
            raise ValueError("incomplete chunk")
    stream.seek(0)
    return size


class Exchange(BaseHTTPRequestHandler):
    timeout = 90
    protocol_version = "HTTP/1.1"

    def log_message(self,*args):
        pass

    def do_GET(self):
        self.handle_rpc()

    def do_POST(self):
        self.handle_rpc()

    def handle_rpc(self):
        self.close_connection = True
        scope = self.server
        expected = ("/info/refs?service=" if self.command=="GET" else "/")+scope.service
        if (self.path!=scope.route+expected or self.headers.get("Origin") or
                self.headers.get("Host")!="127.0.0.1:"+str(scope.server_port) or
                self.headers.get("X-Noter-Request")!=scope.ticket):
            self.send_error(403)
            return
        target=scope.remote
        connection=(http.client.HTTPSConnection if target.scheme=="https" else http.client.HTTPConnection)(
            target.hostname,target.port,timeout=6)
        self.responded=False
        try:
            with tempfile.SpooledTemporaryFile(max_size=2*1024**2,dir=scope.directory) as body:
                length=request_body(self,body) if self.command=="POST" else 0
                headers={"Authorization":"Bearer "+scope.token,"Accept-Encoding":"identity",
                         "X-PDFNoter-Measure":"1","Connection":"close"}
                for name in ("Git-Protocol","Content-Type","Content-Encoding","Accept"):
                    if self.headers.get(name):
                        headers[name]=self.headers[name]
                if self.command=="POST":
                    headers["Content-Length"]=str(length)
                connection.connect()
                connection.sock.settimeout(120)
                sending=scope.service=="git-receive-pack" and length>4
                if sending:
                    connection.sock.setsockopt(socket.SOL_SOCKET,socket.SO_SNDBUF,BLOCK*2)
                connection.putrequest(self.command,target.path+expected,skip_accept_encoding=True)
                for key,value in headers.items():
                    connection.putheader(key,value)
                connection.endheaders()
                if sending:
                    scope.measuring=True
                    meter=TransferRate(scope.progress,"send",length)
                while chunk:=body.read(BLOCK):
                    connection.send(chunk)
                    if sending:
                        meter.advance(len(chunk))
                if sending:
                    scope.progress.record_transfer("send",length)
                with connection.getresponse() as response:
                    self.forward(response)
        except (OSError,http.client.HTTPException) as exc:
            scope.error=transport_error(exc)
        except (ValueError,TypeError,KeyError):
            scope.error=SyncError("互联传输长度或响应格式无效。",422)
        except SyncError as exc:
            scope.error=exc
        finally:
            connection.close()
            if not self.responded:
                self.send_error(502)

    def forward(self, response):
        scope=self.server
        if response.status in (401,403):
            raise RemoteIssue("Git 认证失败，请核对令牌和权限。",response.status,"auth")
        if response.status in (408,429) or response.status>=500:
            raise RemoteIssue("互联服务器暂时不可用（HTTP %d）。"%response.status,response.status)
        if response.status!=200:
            raise SyncError("服务器未接受 Git 请求（HTTP %d）。"%response.status,response.status)
        total=response.length
        if total is not None and not 0<=total<=LIMIT:
            raise SyncError("互联传输大小超出限制。",413)
        self.responded=True
        self.send_response(200)
        self.send_header("Connection","close")
        self.send_header("Content-Type",response.getheader("Content-Type","application/octet-stream"))
        if total is not None:
            self.send_header("Content-Length",str(total))
        self.end_headers()
        receiving=self.command=="POST" and scope.service=="git-upload-pack"
        if receiving:
            scope.measuring=True
            meter=TransferRate(scope.progress,"receive",total)
        count=0
        while chunk:=response.read1(BLOCK):
            count+=len(chunk)
            if count>LIMIT:
                raise SyncError("互联传输大小超出限制。",413)
            if receiving:
                meter.advance(len(chunk))
            self.wfile.write(chunk)
        if total is not None and count!=total:
            raise RemoteIssue("远端传输中断，未收到完整的数据包。")
        if receiving:
            scope.progress.record_transfer("receive",count)


@contextmanager
def measured_git(url, token, command, progress, directory):
    # The listener is process-local in lifetime, loopback-only, and only accepts
    # Git discovery and the one chosen RPC. The peer URL is never client input here.
    with HTTPServer(("127.0.0.1",0),Exchange) as server:
        server.remote=urlsplit(url)
        server.route="/"+secrets.token_hex(16)+".git"
        server.ticket=secrets.token_hex(32)
        server.service="git-upload-pack" if command=="fetch" else "git-receive-pack"
        server.directory=directory
        server.token=token
        server.progress=progress
        server.measuring=False
        server.error=None
        server.address="http://127.0.0.1:%d%s"%(server.server_port,server.route)
        thread=threading.Thread(target=server.serve_forever,args=(.05,),daemon=True,name="notes-git-http")
        thread.start()
        try:
            yield server
        finally:
            server.shutdown()
            thread.join(timeout=2)
        if server.error:
            raise server.error
