"""Prewarmed native picker process and bounded, private atomic-file IPC.

The worker never communicates over stdout (windowed executables have none).
Every request is consumed once; failures discard the worker, never replay a pick.
"""
import ctypes
import json
import logging
import os
from pathlib import Path
import secrets
import shutil
import subprocess
from owned_process import start_owned_helper
import sys
import tempfile
import threading
import time


KINDS = ("pdf", "backup", "ocr-pack", "save-pdf", "save-copy", "screen-color", "choose-color", "bookx-folder")
MAX_MESSAGE = 65536
log = logging.getLogger(__name__)


def _ipc_directory(path):
    resolved = Path(path).resolve()
    if resolved.parent != Path(tempfile.gettempdir()).resolve() or not resolved.name.startswith("pdfnoter-picker-"):
        raise ValueError("Invalid picker IPC directory")
    return resolved


def _remove_ipc(path):
    try:
        shutil.rmtree(_ipc_directory(path), ignore_errors=True)
    except (OSError, ValueError):
        pass


class PickerError(OSError):
    pass


class PickerCancelled(PickerError):
    pass


class PickerOwnerClosed(PickerError):
    pass


class PickerTimeout(PickerError):
    pass


def _read(path):
    with open(path, "rb") as stream:
        raw = stream.read(MAX_MESSAGE + 1)
    if len(raw) > MAX_MESSAGE:
        raise ValueError("Picker IPC message too large")
    value = json.loads(raw)
    if not isinstance(value, dict):
        raise ValueError("Invalid picker IPC message")
    return value


def _write(path, value):
    path = Path(path)
    raw = json.dumps(value, ensure_ascii=False).encode("utf-8")
    if len(raw) > MAX_MESSAGE:
        raise ValueError("Picker IPC message too large")
    temporary = path.with_suffix(".tmp")
    with open(temporary, "wb") as stream:
        stream.write(raw)
    os.replace(temporary, path)


def _local_directory(value):
    """Never stat remembered UNC/mapped-network/removable destinations."""
    if not isinstance(value, str) or not value or value.startswith(("\\\\", "//")):
        return None
    path = Path(value)
    if not path.is_absolute():
        return None
    if os.name == "nt":
        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel.GetDriveTypeW.argtypes = [ctypes.c_wchar_p]
        if kernel.GetDriveTypeW(path.anchor) != 3:  # DRIVE_FIXED only
            return None
    try:
        return str(path) if path.is_dir() else None
    except OSError:
        return None


class PickerBroker:
    def __init__(self, data_dir, command_prefix=None):
        self.data_dir = Path(data_dir)
        self.command_prefix = command_prefix or ([sys.executable] if getattr(sys, "frozen", False) else
            [sys.executable, str(Path(__file__).with_name("launcher.py"))])
        self._lock = threading.Lock()
        self._pick_lock = threading.Lock()
        self._worker = None
        self._closed = False
        self._warming = False

    def prewarm(self):
        with self._lock:
            if self._closed or self._warming or (self._worker and self._worker["process"].poll() is None):
                return
            self._warming = True
        def warm():
            try:
                self._ensure_worker()
            except Exception:
                log.warning("picker helper prewarm failed")
            finally:
                with self._lock:
                    self._warming = False
        threading.Thread(target=warm, name="picker-prewarm", daemon=True).start()

    def _ensure_worker(self):
        with self._lock:
            if self._closed:
                raise PickerCancelled("Picker broker closed")
            if self._worker and self._worker["process"].poll() is None:
                return self._worker
            old = self._worker
            self._worker = None
            if old:
                self._dispose(old)
            directory = Path(tempfile.mkdtemp(prefix="pdfnoter-picker-"))
            token = secrets.token_hex(32)
            try:
                _write(directory / "config.json", {"token": token, "parentPID": os.getpid(),
                    "directoriesFile": str(self.data_dir / "picker-directories.json")})
                started = time.perf_counter()
                process = start_owned_helper(self.command_prefix + ["--picker-worker", str(directory), "--picker-token", token],
                    stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                    creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0)
                self._worker = {"directory": directory, "token": token, "process": process, "started": started}
                return self._worker
            except BaseException:
                _remove_ipc(directory)
                raise

    @staticmethod
    def _dispose(worker):
        process = worker["process"]
        if process.poll() is None:
            try:
                process.terminate()
            except OSError:
                pass
            try:
                process.wait(timeout=1)
            except (OSError, subprocess.TimeoutExpired):
                try:
                    process.kill()
                    process.wait(timeout=1)
                except (OSError, subprocess.TimeoutExpired):
                    pass
        _remove_ipc(worker["directory"])

    def abort(self):
        with self._lock:
            worker, self._worker = self._worker, None
        if worker:
            self._dispose(worker)

    def close(self):
        with self._lock:
            self._closed = True
        self.abort()

    def pick(self, kind, name, owner=None, launcher_pid=None, cancelled=lambda: False, timeout=600):
        if kind not in KINDS or not isinstance(name, str) or len(name) > 1024:
            raise ValueError("Invalid picker request")
        if not self._pick_lock.acquire(blocking=False):
            raise PickerError("Picker already active")
        worker = None
        started = time.perf_counter()
        deadline = time.monotonic() + timeout
        timing = {}
        owner_validated = False
        def check():
            if cancelled():
                raise PickerCancelled("Picker request cancelled")
            if time.monotonic() >= deadline:
                raise PickerTimeout("Picker request timed out")
            if self._closed:
                raise PickerCancelled("Picker broker closed")
            if owner:
                import native_windows
                if native_windows.window_process(owner[0]) != owner[2]:
                    raise PickerOwnerClosed("Picker owner closed")
            if worker and worker["process"].poll() is not None:
                raise PickerError("Picker helper exited")
        try:
            check()
            if owner:
                import native_windows
                validation = time.perf_counter()
                if not native_windows.is_browser_owner(owner[0], launcher_pid, owner[1]):
                    raise PickerOwnerClosed("Invalid picker owner")
                owner_validated = True
                timing["brokerValidationMs"] = round((time.perf_counter() - validation) * 1000, 2)
            worker = self._ensure_worker()
            ready = worker["directory"] / "ready.json"
            while not ready.exists():
                check()
                time.sleep(.01)
            metadata = _read(ready)
            if metadata.get("token") != worker["token"] or metadata.get("pid") != worker["process"].pid:
                raise PickerError("Invalid picker readiness")
            timing["helperReadyMs"] = metadata["helperReadyMs"]
            timing["helperWaitMs"] = round((time.perf_counter() - started) * 1000, 2)
            request_id = secrets.token_hex(16)
            result_file = worker["directory"] / "result.json"
            result_file.unlink(missing_ok=True)
            _write(worker["directory"] / "request.json", {"token": worker["token"], "requestId": request_id,
                "kind": kind, "name": name, "owner": owner, "launcherPID": launcher_pid})
            while not result_file.exists():
                check()
                time.sleep(.01)
            result = _read(result_file)
            if result.get("token") != worker["token"] or result.get("requestId") != request_id:
                raise PickerError("Invalid picker response")
            if result.get("error"):
                raise PickerError("Picker helper failed: " + result["error"])
            selected = result.get("path")
            if selected is not None and not isinstance(selected, str):
                raise PickerError("Invalid picker path response")
            timing.update(result.get("timing", {}))
            timing["totalMs"] = round((time.perf_counter() - started) * 1000, 2)
            log.info("picker timing kind=%s stages=%s", kind, timing)
            return {"path": selected or None, "cancelled": not bool(selected), "timing": timing}
        except BaseException as error:
            self.abort()
            self.prewarm()
            # Closing the reader can remove the IPC directory between a
            # readiness check and opening its response or request file.
            if self._closed and isinstance(error, OSError):
                raise PickerCancelled("Picker broker closed") from error
            raise
        finally:
            try:
                if owner_validated:
                    import native_windows
                    native_windows.restore_owner(owner[0], owner[2], owner[3])
            finally:
                self._pick_lock.release()


def _watch_parent(parent_pid, active, directory):
    """A persistent process handle avoids PID reuse and survives a blocking dialog."""
    if os.name == "nt":
        from ctypes import wintypes
        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
        kernel.OpenProcess.restype = wintypes.HANDLE
        kernel.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
        handle = kernel.OpenProcess(0x100000, False, parent_pid)
        def alive():
            return bool(handle) and kernel.WaitForSingleObject(handle, 0) == 0x102
    else:
        def alive():
            return os.getppid() == parent_pid
    while alive() and directory.exists():
        time.sleep(.1)
    owner = active.get("owner")
    if owner and os.name == "nt":
        import native_windows
        native_windows.restore_owner(owner[0], owner[2], owner[3])
    _remove_ipc(directory)
    os._exit(0)


def worker_main(directory, token):
    """Contain every helper exception to avoid a PyInstaller exception dialog."""
    try:
        directory = _ipc_directory(directory)
        return _worker_loop(directory, token)
    except BaseException:
        return 1


def _worker_loop(directory, token):
    started = time.perf_counter()
    config = _read(directory / "config.json")
    if not isinstance(token, str) or len(token) != 64 or not secrets.compare_digest(config.get("token", ""), token):
        return 1
    active = {}
    threading.Thread(target=_watch_parent, args=(config["parentPID"], active, directory), daemon=True).start()
    import file_dialog
    from native_ui_language import load_preference
    if os.name == "nt":
        import native_windows
    directories_file = Path(config["directoriesFile"])
    try:
        directories = {kind: valid for kind, path in _read(directories_file).items()
                       if kind in KINDS and (valid := _local_directory(path))}
    except (OSError, ValueError):
        directories = {}
    default_directory = _local_directory(str(Path.home())) or _local_directory(str(Path.cwd().anchor))
    _write(directory / "ready.json", {"token": token, "pid": os.getpid(),
        "helperReadyMs": round((time.perf_counter() - started) * 1000, 2)})
    while True:
        request_file = directory / "request.json"
        if not request_file.exists():
            time.sleep(.01)
            continue
        request = _read(request_file)
        request_file.unlink()
        if request.get("token") != token:
            return 1
        request_id = request.get("requestId")
        result = {"token": token, "requestId": request_id}
        owner = request.get("owner")
        owner_validated = False
        try:
            kind, name = request["kind"], request["name"]
            if kind not in KINDS or not isinstance(name, str) or len(name) > 1024:
                raise ValueError("Invalid picker request")
            timing = {}
            validation = time.perf_counter()
            if owner and (len(owner) != 4 or native_windows.window_process(owner[0]) != owner[2] or
                          not native_windows.is_browser_owner(owner[0], request.get("launcherPID"), owner[1])):
                raise ValueError("Invalid picker owner")
            owner_validated = bool(owner)
            active["owner"] = owner
            timing["helperValidationMs"] = round((time.perf_counter() - validation) * 1000, 2)
            load_preference(directories_file.parent)
            path = file_dialog.select_path(kind, name, owner[0] if owner else None, request.get("launcherPID"),
                owner[1] if owner else None, initial_dir=directories.get(kind, default_directory), timing=timing)
            result.update(path=path or None, timing=timing)
            if path and kind not in ("screen-color","choose-color"):
                local = _local_directory(path if kind == "bookx-folder" else str(Path(path).parent))
                if local:
                    directories[kind] = local
                    try:
                        directories_file.parent.mkdir(parents=True, exist_ok=True)
                        _write(directories_file, directories)
                    except OSError:
                        pass  # Selection remains valid if optional memory cannot be saved.
        except BaseException as error:
            result["error"] = type(error).__name__
        finally:
            if owner_validated and os.name == "nt":
                native_windows.restore_owner(owner[0], owner[2], owner[3])
            active["owner"] = None
        _write(directory / "result.json", result)
        if "error" in result:
            return 1
