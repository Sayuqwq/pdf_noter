"""Per-instance handoff of Explorer file activations to the native app window."""
from collections import OrderedDict
from hashlib import sha256
import hmac
import os
from pathlib import Path, PureWindowsPath
import re
import threading


def desktop_registry():
    local = os.environ.get("LOCALAPPDATA") or Path.home() / ".local" / "share"
    return Path(local) / "PDFNoter" / "desktop"


def ticket(owner_token, role):
    if role not in ("publish", "receive", "desktop-input") or not owner_token:
        raise ValueError("Invalid desktop role or owner")
    return hmac.new(owner_token.encode("utf-8"), ("shell-open:" + role).encode("ascii"), sha256).hexdigest()


class ShellOpenError(ValueError):
    def __init__(self, message, status=400):
        super().__init__(message)
        self.status = status


class ShellOpenInbox:
    MAX_PENDING = 128
    MAX_RECENT = 256
    MAX_PATHS = 128
    POLL_SECONDS = 15

    def __init__(self, owner_token):
        self._tickets = {role: ticket(owner_token, role) for role in ("publish", "receive")} if owner_token else {}
        self._condition = threading.Condition()
        self._pending = OrderedDict()
        self._completed = OrderedDict()
        self._closed = False

    def _authorize(self, body, role, fields):
        token = body.get("token")
        if (role not in self._tickets or not isinstance(token, str) or not token.isascii()
                or not hmac.compare_digest(token, self._tickets[role])):
            raise ShellOpenError("Invalid Explorer handoff authorization", 403)
        if set(body) != fields:
            raise ShellOpenError("Invalid Explorer handoff request")

    @staticmethod
    def _request_id(value):
        if not isinstance(value, str) or not re.fullmatch("[0-9a-f]{32}", value):
            raise ShellOpenError("Invalid Explorer request ID")
        return value

    def authorize_clipboard(self, body):
        self._authorize(body, "receive", {"token"})

    def publish(self, body):
        self._authorize(body, "publish", {"token", "requestId", "paths"})
        ident = self._request_id(body["requestId"])
        paths = body["paths"]
        if not isinstance(paths, list) or not 1 <= len(paths) <= self.MAX_PATHS:
            raise ShellOpenError("一次最多可打开 %d 份 PDF。" % self.MAX_PATHS)
        for path in paths:
            if (not isinstance(path, str) or not 1 <= len(path) <= 32767 or "\x00" in path
                    or not path.lower().endswith(".pdf")
                    or not (Path(path).is_absolute() or PureWindowsPath(path).is_absolute())):
                raise ShellOpenError("请选择具有完整路径的 PDF 文件。")
        if sum(map(len, paths)) > 65536:
            raise ShellOpenError("PDF 路径总长度超出限制。")
        # Keep only short fingerprints after acknowledgement. NUL cannot occur in a path.
        try:
            fingerprint = sha256("\0".join(paths).encode("utf-8")).digest()
        except UnicodeEncodeError:
            raise ShellOpenError("PDF 路径编码无效。")
        with self._condition:
            if self._closed:
                raise ShellOpenError("PDF Noter 正在退出。", 503)
            previous = self._completed.get(ident)
            if ident in self._pending:
                previous = self._pending[ident][0]
            if previous is not None:
                if previous != fingerprint:
                    raise ShellOpenError("Explorer request ID already used for other files", 409)
                return {"ok": True}
            if len(self._pending) >= self.MAX_PENDING:
                raise ShellOpenError("等待打开的 PDF 请求过多，请稍后重试。", 429)
            self._pending[ident] = (fingerprint, tuple(paths))
            self._condition.notify_all()
        return {"ok": True}

    def receive(self, body):
        self._authorize(body, "receive", {"token"})
        with self._condition:
            self._condition.wait_for(lambda: self._pending or self._closed, self.POLL_SECONDS)
            if self._closed:
                raise ShellOpenError("PDF Noter 正在退出。", 503)
            if not self._pending:
                return {"request": None}
            ident = next(iter(self._pending))
            return {"request": {"id": ident, "paths": list(self._pending[ident][1])}}

    def acknowledge(self, body):
        self._authorize(body, "receive", {"token", "id"})
        ident = self._request_id(body["id"])
        with self._condition:
            if ident in self._completed:
                return {"ok": True}
            if ident != next(iter(self._pending), None):
                raise ShellOpenError("Explorer request is not at the front of the queue", 409)
            self._completed[ident] = self._pending.pop(ident)[0]
            if len(self._completed) > self.MAX_RECENT:
                self._completed.popitem(last=False)
        return {"ok": True}

    def close(self):
        with self._condition:
            self._closed = True
            self._condition.notify_all()
