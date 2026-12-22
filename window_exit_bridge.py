"""Private Chromium pipe bridge for the portable window's save-before-close flow.

This uses Chromium's Windows inherited-handle pipe protocol, not a debug port.
The frontend must keep its ordinary beforeunload guard and expose
``window.__pdfNoterRequestClose()``. Only an exact True result permits Page.close.
Navigation/reload dialogs retain Chromium's normal behavior. A native window
subclass vetoes close before Chromium can offer its discard-and-leave dialog.
"""
import json
import os
import queue
import re
import subprocess
import threading
import time
from urllib.parse import urlsplit

from native_close_guard import NativeCloseGuard


class BridgeError(RuntimeError):
    pass


def window_tabs_snapshot(value):
    """Only ordered library identities go into the next reader window."""
    if not isinstance(value, dict) or set(value) != {"ids", "activeId"}:
        return None
    ids, active = value["ids"], value["activeId"]
    if not isinstance(ids, list) or any(not isinstance(i, str) or not re.fullmatch(r"[a-f0-9]{64}", i) for i in ids):
        return None
    if len(ids) != len(set(ids)) or (active is not None and active not in ids):
        return None
    return {"ids": ids, "activeId": active}


class _PipeConnection:
    MAX_MESSAGE = 1024 * 1024

    def __init__(self, read_fd, write_fd, on_event):
        self.read_fd, self.write_fd = read_fd, write_fd
        self.on_event = on_event
        self._lock = threading.Lock()
        self._pending = {}
        self._sequence = 0
        self._error = None
        self._reader = threading.Thread(target=self._read, name="window-exit-pipe", daemon=True)

    def start(self):
        self._reader.start()

    def command(self, method, params=None, session=None, timeout=10):
        response = queue.Queue(maxsize=1)
        with self._lock:
            if self._error:
                raise BridgeError(str(self._error))
            self._sequence += 1
            ident = self._sequence
            message = {"id": ident, "method": method, "params": params or {}}
            if session:
                message["sessionId"] = session
            payload = json.dumps(message, separators=(",", ":")).encode("utf-8") + b"\0"
            if len(payload) > self.MAX_MESSAGE:
                raise BridgeError("Browser command is too large")
            self._pending[ident] = response
            try:
                while payload:
                    sent = os.write(self.write_fd, payload)
                    if not sent:
                        raise OSError("Browser pipe closed")
                    payload = payload[sent:]
            except OSError as error:
                self._pending.pop(ident, None)
                raise BridgeError(str(error))
        try:
            result = response.get(timeout=timeout)
        except queue.Empty:
            raise BridgeError("Browser command timed out: " + method)
        finally:
            with self._lock:
                self._pending.pop(ident, None)
        if isinstance(result, Exception):
            raise BridgeError(str(result))
        if "error" in result:
            raise BridgeError("%s: %s" % (method, result["error"].get("message", "failed")))
        return result.get("result", {})

    def _read(self):
        buffered = bytearray()
        try:
            while True:
                chunk = os.read(self.read_fd, 65536)
                if not chunk:
                    raise BridgeError("Browser pipe disconnected")
                buffered.extend(chunk)
                while True:
                    end = buffered.find(0)
                    if end < 0:
                        if len(buffered) > self.MAX_MESSAGE:
                            raise BridgeError("Browser message is too large")
                        break
                    if end > self.MAX_MESSAGE:
                        raise BridgeError("Browser message is too large")
                    raw = bytes(buffered[:end])
                    del buffered[:end + 1]
                    if not raw:
                        continue
                    message = json.loads(raw.decode("utf-8"))
                    if not isinstance(message, dict):
                        raise BridgeError("Invalid browser message")
                    if "id" in message:
                        with self._lock:
                            pending = self._pending.get(message["id"])
                            if pending is not None and pending.empty():
                                pending.put_nowait(message)
                    else:
                        self.on_event(message)
        except (OSError, ValueError, TypeError, BridgeError) as error:
            self.fail(error)

    def fail(self, error):
        with self._lock:
            self._error = error
            for pending in self._pending.values():
                if pending.empty():
                    pending.put_nowait(error)

    def close(self):
        self.fail(BridgeError("Browser bridge closed"))
        # Caller guarantees the browser has already exited. Closing its command
        # pipe while it is alive can itself make Chromium exit without a save.
        for descriptor in (self.write_fd, self.read_fd):
            try:
                os.close(descriptor)
            except OSError:
                pass
        self._reader.join(timeout=1)


class WindowExitBridge:
    """One owned Chromium child, one app target, no external debugger endpoint.

    Construct before Popen; append browser_arguments and merge process_options.
    Call start(process) after Popen, then close() only after process.wait().
    A failed start may be logged while leaving the original native guard alive.
    Never terminate the browser because a bridge command timed out.
    """
    def __init__(self, url, guard_dll, report_error=None, open_files_token=None, ai_window_token=None, previous_tabs=None, reader_token=None, restore_after_update=False):
        if os.name != "nt":
            raise BridgeError("Window exit bridge requires Windows")
        parsed = urlsplit(url)
        if parsed.scheme != "http" or parsed.hostname != "127.0.0.1" or not parsed.port:
            raise BridgeError("Window exit bridge requires the owned loopback service")
        self.url = url.rstrip("/") + "/"
        self.startup_url = self.url + "native-startup.html"
        self.origin = "%s://%s" % (parsed.scheme, parsed.netloc)
        self.report_error = report_error or (lambda message: None)
        self.open_files_token = open_files_token
        self.ai_window_token = ai_window_token
        self.reader_token = reader_token
        self.previous_tabs = window_tabs_snapshot(previous_tabs)
        self.restore_after_update = restore_after_update
        self.restart_requested = False
        self.approved_tabs = None
        self.guard_dll = guard_dll
        self._guard = None
        self.navigation_started = False
        self.process = None
        self.session = None
        self.target = None
        self.ready = False
        self._closing = False
        self._request_lock = threading.Lock()
        self._stopped = threading.Event()
        self._child_fds = []
        self._connection = None
        self._frame_probe = None
        self._closed = False
        descriptors = []
        try:
            child_read, parent_write = os.pipe()
            descriptors.extend((child_read, parent_write))
            parent_read, child_write = os.pipe()
            descriptors.extend((parent_read, child_write))
            import msvcrt
            self._handles = [msvcrt.get_osfhandle(fd) for fd in (child_read, child_write)]
            for handle in self._handles:
                os.set_handle_inheritable(handle, True)
            self._child_fds = [child_read, child_write]
            self._connection = _PipeConnection(parent_read, parent_write, lambda message: None)
        except Exception:
            for descriptor in descriptors:
                os.close(descriptor)
            raise

    @property
    def browser_arguments(self):
        return ["--remote-debugging-pipe", "--remote-debugging-io-pipes=%d,%d" % tuple(self._handles)]

    def process_options(self):
        startup = subprocess.STARTUPINFO()
        startup.lpAttributeList = {"handle_list": list(self._handles)}
        return {"startupinfo": startup, "close_fds": True}

    def start(self, process, timeout=15, frame_probe=None):
        if self.process is not None:
            raise BridgeError("Browser bridge already started")
        self.process = process
        self._close_child_ends()
        self._connection.start()
        if frame_probe:
            try:
                self.enable_frame_probe(*frame_probe)
            except OSError as error:
                self.report_error("Browser frame probe unavailable: %s" % error)
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            targets = self._connection.command("Target.getTargets").get("targetInfos", [])
            matches = [target for target in targets if target.get("type") == "page"
                       and target.get("url") == self.startup_url]
            if len(matches) == 1:
                self.target = matches[0]["targetId"]
                break
            if process.poll() is not None:
                raise BridgeError("Browser exited before its app target was ready")
            time.sleep(.05)
        if not self.target:
            raise BridgeError("Owned browser startup target was not found")
        result = self._connection.command("Target.attachToTarget", {"targetId": self.target, "flatten": True})
        self.session = result["sessionId"]
        self._command("Page.enable")
        # The service gets a new port on launch. Grant clipboard access to
        # this exact reader origin before its first document can receive paste.
        try:
            for name in ("clipboard-read", "clipboard-write"):
                self._connection.command("Browser.setPermission", {
                    "permission": {"name": name}, "setting": "granted", "origin": self.origin,
                })
        except BridgeError as error:
            self.report_error("Clipboard permission setup failed: %s" % error)
        self._guard = NativeCloseGuard(process, self.guard_dll, self.request_close)
        self._guard.install(timeout=max(.1, deadline - time.monotonic()))
        script = ("if(window===window.top&&location.origin===%s){"
                  "window.__pdfNoterNativeExitReady=true;"
                  "window.__pdfNoterPreviousTabs=%s;"
                  "window.__pdfNoterRestoreAfterUpdate=%s;"
                  "window.__pdfNoterOpenFilesToken=%s;"
                  "window.__pdfNoterAiToken=%s;"
                  "window.__pdfNoterWindowAccess=%s;"
                  "window.dispatchEvent(new Event('pdf-noter-native-exit-ready'));}") % (
                      json.dumps(self.origin), json.dumps(self.previous_tabs), json.dumps(self.restore_after_update),
                      json.dumps(self.open_files_token), json.dumps(self.ai_window_token), json.dumps(self.reader_token))
        self._command("Page.addScriptToEvaluateOnNewDocument", {"source": script})
        self._command("Runtime.evaluate", {"expression": script})
        self.ready = True
        self.navigation_started = True
        self._command("Page.navigate", {"url": self.url})
        return True

    def _command(self, method, params=None, timeout=10):
        return self._connection.command(method, params, self.session, timeout)

    def enable_frame_probe(self, directory, instance):
        from browser_frame_probe import BrowserFrameProbe
        self._frame_probe = BrowserFrameProbe(self._connection, directory, instance)
        self._connection.on_event = self._frame_probe.event
        self._frame_probe.thread.start()

    def request_close(self):
        if not self.ready or self._stopped.is_set():
            return
        with self._request_lock:
            if self._closing:
                return
            self._closing = True
        threading.Thread(target=self._request_close, name="window-exit-save", daemon=True).start()

    def _request_close(self):
        try:
            expression = ("(async()=>{if(location.origin!==%s||"
                          "typeof window.__pdfNoterRequestClose!=='function')return false;"
                          "if((await window.__pdfNoterRequestClose())!==true)return false;"
                          "return [true,window.__pdfNoterExitTabs(),window.__pdfNoterRestartRequested===true];})()") % json.dumps(self.origin)
            result = self._command("Runtime.evaluate", {"expression": expression,
                                   "awaitPromise": True, "returnByValue": True}, timeout=None)
            if "exceptionDetails" in result:
                raise BridgeError("The app could not finish saving before close")
            decision = result.get("result", {}).get("value")
            self.approved_tabs = None
            if isinstance(decision, list) and len(decision) in (2,3) and decision[0] is True and not self._stopped.is_set():
                self.approved_tabs = window_tabs_snapshot(decision[1])
                if self.approved_tabs is None:
                    raise BridgeError("The reader could not capture its open tabs")
                self.restart_requested = len(decision) == 3 and decision[2] is True
                self._command("Page.close")
        except BridgeError as error:
            if self.process is not None and self.process.poll() is None:
                self.report_error(str(error))
                try:
                    self._command("Runtime.evaluate", {"expression":
                        "if(typeof window.__pdfNoterCloseFailed==='function')window.__pdfNoterCloseFailed()"})
                    self.approved_tabs = None
                    self.restart_requested = False
                except BridgeError:
                    pass
        finally:
            with self._request_lock:
                self._closing = False

    def _close_child_ends(self):
        for descriptor in self._child_fds:
            os.close(descriptor)
        self._child_fds = []

    def abort_startup(self):
        """Gracefully close only a child that was never sent the editable app.

        False means navigation was issued/uncertain: keep both service and bridge
        alive until normal browser exit. Never disconnect a live debugger pipe.
        """
        if self.navigation_started:
            return False
        if self.process is None or self.process.poll() is not None:
            return True
        if self._guard is not None:
            try:
                self._guard.uninstall_startup()
            except Exception as error:
                # The only page ever requested is still the static startup
                # screen. A failed removal must not bypass graceful shutdown.
                self.report_error(str(error))
        try:
            self._connection.command("Browser.close", timeout=3)
        except BridgeError:
            pass  # Browser.close may disconnect before its response arrives.
        try:
            self.process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            return False
        return True

    def close(self):
        if self._closed:
            return
        if self.process is not None and self.process.poll() is None:
            raise BridgeError("Refusing to disconnect a live browser's exit bridge")
        self._closed = True
        self._stopped.set()
        self.ready = False
        if self._frame_probe is not None:
            self._frame_probe.close()
        if self._guard is not None:
            self._guard.close()
        self._close_child_ends()
        if self.process is not None:
            self._connection.close()
        elif self._connection is not None:
            for descriptor in (self._connection.read_fd, self._connection.write_fd):
                os.close(descriptor)
