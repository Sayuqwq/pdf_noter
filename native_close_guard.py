"""Veto native close messages for one validated owned Chromium app window.

The tiny DLL is loaded only into the browser's top-level UI thread, never a
sandboxed renderer. The event has no name or network endpoint. Startup must keep
the browser on its static startup page until installation is acknowledged.
"""
import ctypes
from ctypes import wintypes
import os
from pathlib import Path
import threading
import time

from native_windows import browser_owner, is_browser_owner, window_process


GUARD_OK = 0x50444e47


class CloseGuardError(RuntimeError):
    pass


class NativeCloseGuard:
    def __init__(self, process, dll_path, on_close):
        if os.name != "nt":
            raise CloseGuardError("Native close guard requires Windows")
        self.process = process
        self.dll_path = Path(dll_path).resolve()
        if not self.dll_path.is_file():
            raise CloseGuardError("Missing native close guard: " + str(self.dll_path))
        self.on_close = on_close
        self.hwnd = None
        self._event = None
        self._thread = None
        self._remote_event = None
        self._stopped = threading.Event()
        self.kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        self.user = ctypes.WinDLL("user32", use_last_error=True)
        self._configure()

    def _configure(self):
        kernel, user = self.kernel, self.user
        kernel.GetCurrentProcess.restype = wintypes.HANDLE
        kernel.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
        kernel.OpenProcess.restype = wintypes.HANDLE
        kernel.CloseHandle.argtypes = [wintypes.HANDLE]
        kernel.CreateEventW.argtypes = [ctypes.c_void_p, wintypes.BOOL, wintypes.BOOL, wintypes.LPCWSTR]
        kernel.CreateEventW.restype = wintypes.HANDLE
        kernel.DuplicateHandle.argtypes = [wintypes.HANDLE, wintypes.HANDLE, wintypes.HANDLE,
                                          ctypes.POINTER(wintypes.HANDLE), wintypes.DWORD,
                                          wintypes.BOOL, wintypes.DWORD]
        kernel.DuplicateHandle.restype = wintypes.BOOL
        kernel.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
        kernel.WaitForSingleObject.restype = wintypes.DWORD
        user.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
        user.GetWindowThreadProcessId.restype = wintypes.DWORD
        user.RegisterWindowMessageW.argtypes = [wintypes.LPCWSTR]
        user.RegisterWindowMessageW.restype = wintypes.UINT
        user.SetWindowsHookExW.argtypes = [ctypes.c_int, ctypes.c_void_p, wintypes.HMODULE, wintypes.DWORD]
        user.SetWindowsHookExW.restype = wintypes.HANDLE
        user.UnhookWindowsHookEx.argtypes = [wintypes.HANDLE]
        user.SendMessageTimeoutW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM,
                                            wintypes.LPARAM, wintypes.UINT, wintypes.UINT,
                                            ctypes.POINTER(ctypes.c_size_t)]
        user.SendMessageTimeoutW.restype = ctypes.c_size_t

    def install(self, timeout=10):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline and self.process.poll() is None:
            self.hwnd = browser_owner(os.getpid(), self.process.pid)
            if self.hwnd:
                break
            time.sleep(.05)
        if not self.hwnd or not is_browser_owner(self.hwnd, os.getpid(), self.process.pid):
            raise CloseGuardError("Owned Chromium window was not found")
        owner_pid = window_process(self.hwnd)
        owner = self.kernel.OpenProcess(0x0040, False, owner_pid)  # PROCESS_DUP_HANDLE
        if not owner:
            raise ctypes.WinError(ctypes.get_last_error())
        try:
            self._event = self.kernel.CreateEventW(None, False, False, None)
            if not self._event:
                raise ctypes.WinError(ctypes.get_last_error())
            remote = wintypes.HANDLE()
            if not self.kernel.DuplicateHandle(self.kernel.GetCurrentProcess(), self._event,
                                               owner, ctypes.byref(remote), 0, False, 2):
                raise ctypes.WinError(ctypes.get_last_error())
            self._remote_event = remote.value
            self._dll = ctypes.WinDLL(str(self.dll_path), use_last_error=True)
            owner_check = wintypes.DWORD()
            thread = self.user.GetWindowThreadProcessId(self.hwnd, ctypes.byref(owner_check))
            if owner_check.value != owner_pid or not is_browser_owner(self.hwnd, os.getpid(), self.process.pid):
                raise CloseGuardError("Browser window ownership changed")
            hook = self.user.SetWindowsHookExW(4, ctypes.cast(self._dll.CloseGuardHook, ctypes.c_void_p),
                                              self._dll._handle, thread)
            if not hook:
                raise ctypes.WinError(ctypes.get_last_error())
            try:
                message = self.user.RegisterWindowMessageW("PDFNoter.CloseGuard.Install.v1")
                result = ctypes.c_size_t()
                acknowledged = self.user.SendMessageTimeoutW(self.hwnd, message, remote.value, 0,
                                                             0x0002, 5000, ctypes.byref(result))
                if not acknowledged or result.value != GUARD_OK:
                    # Query an uncertain result; never replay installation.
                    query = self.user.RegisterWindowMessageW("PDFNoter.CloseGuard.Query.v1")
                    acknowledged = self.user.SendMessageTimeoutW(self.hwnd, query, remote.value, 0,
                                                                 0x0002, 2000, ctypes.byref(result))
                    if not acknowledged or result.value != GUARD_OK:
                        raise CloseGuardError("Native close guard was not acknowledged")
            finally:
                self.user.UnhookWindowsHookEx(hook)
        finally:
            self.kernel.CloseHandle(owner)
        self._thread = threading.Thread(target=self._watch, name="native-window-close", daemon=True)
        self._thread.start()
        return self.hwnd

    def _watch(self):
        while not self._stopped.is_set() and self.process.poll() is None:
            result = self.kernel.WaitForSingleObject(self._event, 200)
            if result == 0 and is_browser_owner(self.hwnd, os.getpid(), self.process.pid):
                self.on_close()
            elif result not in (0, 258):
                break

    def close(self):
        if self.process.poll() is None:
            raise CloseGuardError("Refusing to remove a live browser's close guard")
        self._stopped.set()
        if self._thread is not None:
            self._thread.join(timeout=1)
        if self._event is not None:
            self.kernel.CloseHandle(self._event)
            self._event = None

    def uninstall_startup(self):
        """Only the bridge may call this, before sending any editable navigation."""
        if self.hwnd and self._remote_event:
            if not is_browser_owner(self.hwnd, os.getpid(), self.process.pid):
                raise CloseGuardError("Startup window ownership changed")
            message = self.user.RegisterWindowMessageW("PDFNoter.CloseGuard.Remove.v1")
            result = ctypes.c_size_t()
            sent = self.user.SendMessageTimeoutW(self.hwnd, message, self._remote_event, 0,
                                                 0x0002, 2000, ctypes.byref(result))
            if not sent or result.value != GUARD_OK:
                query = self.user.RegisterWindowMessageW("PDFNoter.CloseGuard.Query.v1")
                checked = self.user.SendMessageTimeoutW(self.hwnd, query, self._remote_event, 0,
                                                        0x0002, 2000, ctypes.byref(result))
                if not checked or result.value == GUARD_OK:
                    raise CloseGuardError("Could not verify startup close guard removal")
        self._stopped.set()
