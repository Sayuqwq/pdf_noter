"""Owned Chromium viewport fullscreen, without browser fullscreen or key hooks.

Chromium draws its app title itself: removing WS_CAPTION alone does not hide it.
Align the render-widget rectangle with the monitor and clip the surrounding
window instead. All saved Win32 state belongs to one validated window identity.
"""
import contextlib
import ctypes
from ctypes import wintypes
import os
import threading
import time

import native_windows as nw
from pdf_backend import ApiError


class FullscreenController:
    def __init__(self, resolve_owner, picker_lock, native=None):
        self.resolve_owner = resolve_owner
        self.picker_lock = picker_lock
        self.native = native if native is not None else (WindowsFullscreen() if os.name == "nt" else None)
        self.lock = threading.RLock()
        self.saved = None
        self.identity = None
        self.closed = False

    def _owner(self):
        if self.closed or self.native is None:
            return None
        try:
            return self.resolve_owner()
        except (ApiError, OSError, ValueError, TypeError):
            return None

    def _validate(self):
        owner = self._owner()
        if owner is None or tuple(owner[:3]) != self.identity:
            raise ApiError("The owned browser window is no longer available", 409)

    def _state(self, owner):
        return {"supported": owner is not None, "enabled": bool(owner is not None and self.saved is not None
            and tuple(owner[:3]) == self.identity and self.native.active(owner[0], self.saved))}

    def state(self):
        with self.lock:
            return self._state(self._owner())

    def set_enabled(self, enabled):
        if type(enabled) is not bool:
            raise ApiError("enabled must be a boolean")
        with self.lock:
            # Shares admission with the native picker; no race between checking
            # modal state and starting a fullscreen transition.
            if not self.picker_lock.acquire(blocking=False):
                raise ApiError("Close the native file picker before changing fullscreen", 409)
            try:
                owner = self._owner()
                if owner is None:
                    raise ApiError("Fullscreen requires the launcher-owned browser window", 409)
                identity = tuple(owner[:3])
                if self.saved is not None and identity != self.identity:
                    # Never apply an old placement to a replacement HWND.
                    self.native.release(self.saved)
                    self.saved = self.identity = None
                if enabled and self.saved is not None and self.native.active(owner[0], self.saved):
                    return self._state(owner)
                if not enabled and self.saved is None:
                    return self._state(owner)
                self.identity = identity
                if self.saved is None:
                    self.saved = self.native.snapshot(owner[0])
                try:
                    if enabled:
                        self.native.enter(owner[0], self.saved, self._validate)
                    else:
                        self.native.restore(owner[0], self.saved, self._validate)
                except Exception as error:
                    try:
                        self.native.restore(owner[0], self.saved, self._validate)
                    except Exception:
                        # Keep the original placement for a later explicit exit
                        # or shutdown. GET observes the actual native viewport.
                        pass
                    else:
                        self.native.release(self.saved)
                        self.saved = self.identity = None
                    if isinstance(error, ApiError):
                        raise
                    raise ApiError("The native fullscreen transition failed; read its current state before retrying", 503) from error
                if not enabled:
                    self.native.release(self.saved)
                    self.saved = self.identity = None
                return self._state(owner)
            finally:
                self.picker_lock.release()

    def close(self):
        with self.lock:
            if self.saved is not None:
                try:
                    self.native.restore(self.identity[0], self.saved, self._validate)
                except (ApiError, OSError):
                    pass  # The browser may already have exited.
                finally:
                    self.native.release(self.saved)
                    self.saved = self.identity = None
            self.closed = True


class Placement(ctypes.Structure):
    _fields_ = [("length", wintypes.UINT), ("flags", wintypes.UINT), ("showCmd", wintypes.UINT),
                ("ptMinPosition", wintypes.POINT), ("ptMaxPosition", wintypes.POINT),
                ("rcNormalPosition", wintypes.RECT)]


class MonitorInfo(ctypes.Structure):
    _fields_ = [("cbSize", wintypes.DWORD), ("rcMonitor", wintypes.RECT),
                ("rcWork", wintypes.RECT), ("dwFlags", wintypes.DWORD)]


def rect_tuple(rect):
    return rect.left, rect.top, rect.right, rect.bottom


class WindowsFullscreen:
    POSITION_FLAGS = 0x0414  # NOZORDER | NOACTIVATE | NOSENDCHANGING

    def __init__(self):
        self.user = nw.user
        self.gdi = ctypes.WinDLL("gdi32", use_last_error=True)
        signatures = {
            "GetWindowLongW": ([wintypes.HWND, ctypes.c_int], wintypes.LONG),
            "GetWindowRect": ([wintypes.HWND, ctypes.POINTER(wintypes.RECT)], wintypes.BOOL),
            "IsIconic": ([wintypes.HWND], wintypes.BOOL),
            "GetWindowPlacement": ([wintypes.HWND, ctypes.POINTER(Placement)], wintypes.BOOL),
            "SetWindowPlacement": ([wintypes.HWND, ctypes.POINTER(Placement)], wintypes.BOOL),
            "SetWindowPos": ([wintypes.HWND, wintypes.HWND, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, wintypes.UINT], wintypes.BOOL),
            "MonitorFromWindow": ([wintypes.HWND, wintypes.DWORD], wintypes.HANDLE),
            "GetMonitorInfoW": ([wintypes.HANDLE, ctypes.POINTER(MonitorInfo)], wintypes.BOOL),
            "GetWindowRgn": ([wintypes.HWND, wintypes.HRGN], ctypes.c_int),
            "SetWindowRgn": ([wintypes.HWND, wintypes.HRGN, wintypes.BOOL], ctypes.c_int),
            "EnumChildWindows": ([wintypes.HWND, nw.CALLBACK, wintypes.LPARAM], wintypes.BOOL),
            "SetThreadDpiAwarenessContext": ([ctypes.c_void_p], ctypes.c_void_p),
        }
        for name, (arguments, result) in signatures.items():
            function = getattr(self.user, name)
            function.argtypes, function.restype = arguments, result
        self.gdi.CreateRectRgn.argtypes = [ctypes.c_int] * 4
        self.gdi.CreateRectRgn.restype = wintypes.HRGN
        self.gdi.CombineRgn.argtypes = [wintypes.HRGN, wintypes.HRGN, wintypes.HRGN, ctypes.c_int]
        self.gdi.DeleteObject.argtypes = [wintypes.HGDIOBJ]
        self.gdi.GetRgnBox.argtypes = [wintypes.HRGN, ctypes.POINTER(wintypes.RECT)]

    @contextlib.contextmanager
    def dpi(self):
        previous = self.user.SetThreadDpiAwarenessContext(ctypes.c_void_p(-4))
        try:
            yield
        finally:
            if previous:
                self.user.SetThreadDpiAwarenessContext(previous)

    @staticmethod
    def check(result):
        if not result:
            raise ctypes.WinError(ctypes.get_last_error())
        return result

    def rect(self, hwnd):
        rect = wintypes.RECT()
        self.check(self.user.GetWindowRect(hwnd, ctypes.byref(rect)))
        return rect_tuple(rect)

    def viewport(self, hwnd):
        children = []
        @nw.CALLBACK
        def visit(child, _):
            name = ctypes.create_unicode_buffer(256)
            self.user.GetClassNameW(child, name, len(name))
            # Chromium's render-widget HWND is an accessibility/input host and
            # can be hidden while DirectComposition paints its live viewport.
            if name.value == "Chrome_RenderWidgetHostHWND":
                children.append(self.rect(child))
            return True
        self.user.EnumChildWindows(hwnd, visit, 0)
        if len(children) != 1:
            raise OSError("The browser does not have one unambiguous page viewport")
        return children[0]

    def monitor(self, hwnd):
        info = MonitorInfo(); info.cbSize = ctypes.sizeof(info)
        self.check(self.user.GetMonitorInfoW(self.user.MonitorFromWindow(hwnd, 2), ctypes.byref(info)))
        return rect_tuple(info.rcMonitor)

    def snapshot(self, hwnd):
        with self.dpi():
            placement = Placement(); placement.length = ctypes.sizeof(placement)
            self.check(self.user.GetWindowPlacement(hwnd, ctypes.byref(placement)))
            region = self.check(self.gdi.CreateRectRgn(0, 0, 0, 0))
            if not self.user.GetWindowRgn(hwnd, region):
                self.gdi.DeleteObject(region)
                region = None
            return {"style": self.user.GetWindowLongW(hwnd, -16), "exstyle": self.user.GetWindowLongW(hwnd, -20),
                    "placement": placement, "rect": self.rect(hwnd), "region": region, "target": self.monitor(hwnd)}

    def position(self, hwnd, rect, validate):
        validate()
        x, y, right, bottom = rect
        self.check(self.user.SetWindowPos(hwnd, None, x, y, right-x, bottom-y, self.POSITION_FLAGS))

    def region(self, hwnd, region, validate):
        try:
            validate()
        except Exception:
            if region:
                self.gdi.DeleteObject(region)
            raise
        # SetWindowRgn takes ownership only on success.
        if not self.user.SetWindowRgn(hwnd, region, True):
            if region:
                self.gdi.DeleteObject(region)
            raise ctypes.WinError(ctypes.get_last_error())

    def enter(self, hwnd, saved, validate):
        with self.dpi():
            target = self.monitor(hwnd)
            saved["target"] = target
            if self.user.IsIconic(hwnd):
                placement = Placement.from_buffer_copy(saved["placement"])
                placement.showCmd = 3 if placement.flags & 2 else 1
                validate()
                self.check(self.user.SetWindowPlacement(hwnd, ctypes.byref(placement)))
            # Keep the current Chromium frame metrics, including maximized
            # insets. Translate all four measured viewport edges in one move.
            # Restoring a maximized window first exposes its smaller normal
            # rectangle and repaints the PDF at that intermediate size.
            deadline = time.monotonic() + 1.5
            while True:
                try:
                    outer, page = self.rect(hwnd), self.viewport(hwnd)
                    break
                except OSError:
                    if time.monotonic() >= deadline:
                        raise
                    time.sleep(.01)
            adjusted = tuple(outer[i] + target[i] - page[i] for i in range(4))
            self.position(hwnd, adjusted, validate)
            previous = None
            while time.monotonic() < deadline:
                try:
                    outer, page = self.rect(hwnd), self.viewport(hwnd)
                except OSError:
                    previous = None
                    time.sleep(.01)
                    continue
                if all(abs(page[i] - target[i]) <= 1 for i in range(4)):
                    break
                # A late WM_SIZE or DPI change can invalidate the prediction.
                # Correct only settled geometry, never a stale child rectangle.
                if previous == (outer, page):
                    adjusted = tuple(outer[i] + target[i] - page[i] for i in range(4))
                    self.position(hwnd, adjusted, validate)
                    previous = None
                else:
                    previous = (outer, page)
                time.sleep(.01)
            else:
                raise OSError("Chromium viewport did not reach monitor bounds")
            outer = self.rect(hwnd)
            clip = self.check(self.gdi.CreateRectRgn(target[0]-outer[0], target[1]-outer[1],
                                                   target[2]-outer[0], target[3]-outer[1]))
            self.region(hwnd, clip, validate)
            saved["entered"] = True
            if not self.active(hwnd, saved):
                raise OSError("Fullscreen viewport validation failed")

    def active(self, hwnd, saved):
        with self.dpi():
            try:
                if self.user.IsIconic(hwnd):
                    return bool(saved.get("entered"))  # Minimize does not exit the session.
                if not all(abs(a-b) <= 1 for a, b in zip(self.viewport(hwnd), saved["target"])):
                    return False
                outer = self.rect(hwnd)
                target = saved["target"]
                expected = (target[0]-outer[0], target[1]-outer[1], target[2]-outer[0], target[3]-outer[1])
                region = self.check(self.gdi.CreateRectRgn(0, 0, 0, 0))
                try:
                    bounds = wintypes.RECT()
                    return bool(self.user.GetWindowRgn(hwnd, region) == 2 and
                                self.gdi.GetRgnBox(region, ctypes.byref(bounds)) == 2 and
                                rect_tuple(bounds) == expected)
                finally:
                    self.gdi.DeleteObject(region)
            except OSError:
                return False

    def restore(self, hwnd, saved, validate):
        with self.dpi():
            # Move the still-clipped window directly back. Retaining WS_MAXIMIZE
            # preserves its normal restore rectangle. Calling SetWindowPlacement
            # alone on an already maximized window does not restore its bounds.
            if self.rect(hwnd) != saved["rect"] and saved["placement"].showCmd != 2:
                self.position(hwnd, saved["rect"], validate)
            placement = Placement(); placement.length = ctypes.sizeof(placement)
            self.check(self.user.GetWindowPlacement(hwnd, ctypes.byref(placement)))
            if bytes(placement) != bytes(saved["placement"]):
                validate()
                self.check(self.user.SetWindowPlacement(hwnd, ctypes.byref(saved["placement"])))
            region = None
            if saved["region"]:
                region = self.check(self.gdi.CreateRectRgn(0, 0, 0, 0))
                if not self.gdi.CombineRgn(region, saved["region"], None, 5):
                    self.gdi.DeleteObject(region)
                    raise OSError("Cannot copy the original window region")
            self.region(hwnd, region, validate)

    def release(self, saved):
        if saved.get("region"):
            self.gdi.DeleteObject(saved["region"])
            saved["region"] = None
