"""Outward relative mouse travel at a physical desktop edge during one reader drag."""
import ctypes
from ctypes import wintypes as wt
import time


class Device(ctypes.Structure):
    _fields_ = [('page', wt.USHORT), ('usage', wt.USHORT), ('flags', wt.DWORD), ('target', wt.HWND)]


class Header(ctypes.Structure):
    _fields_ = [('kind', wt.DWORD), ('size', wt.DWORD), ('device', wt.HANDLE), ('param', wt.WPARAM)]


class Mouse(ctypes.Structure):
    _fields_ = [('flags', wt.USHORT), ('buttons', wt.ULONG), ('raw_buttons', wt.ULONG),
                ('dx', wt.LONG), ('dy', wt.LONG), ('extra', wt.ULONG)]


class Packet(ctypes.Structure):
    _fields_ = [('header', Header), ('mouse', Mouse)]


def edge_motion(hwnd, direction, stopped):
    # This HTTP worker owns its message-only window. Only the mouse is
    # registered, and only until release, focus loss, disconnect or shutdown.
    user = ctypes.WinDLL('user32', use_last_error=True)
    def api(name, result, *args):
        fn = getattr(user, name)
        fn.restype, fn.argtypes = result, list(args)
        return fn
    foreground = api('GetForegroundWindow', wt.HWND)
    key = api('GetAsyncKeyState', ctypes.c_short, ctypes.c_int)
    if foreground() != hwnd or not key(1) & 0x8000:
        return
    dpi = api('SetThreadDpiAwarenessContext', wt.HANDLE, wt.HANDLE)
    create = api('CreateWindowExW', wt.HWND, wt.DWORD, wt.LPCWSTR, wt.LPCWSTR, wt.DWORD,
                 ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, wt.HWND, wt.HMENU, wt.HINSTANCE, wt.LPVOID)
    register = api('RegisterRawInputDevices', wt.BOOL, ctypes.POINTER(Device), wt.UINT, wt.UINT)
    read = api('GetRawInputData', wt.UINT, wt.HANDLE, wt.UINT, wt.LPVOID, ctypes.POINTER(wt.UINT), wt.UINT)
    cursor = api('GetCursorPos', wt.BOOL, ctypes.POINTER(wt.POINT))
    monitor = api('MonitorFromPoint', wt.HANDLE, wt.POINT, wt.DWORD)
    clip = api('GetClipCursor', wt.BOOL, ctypes.POINTER(wt.RECT))
    message = api('GetMessageW', ctypes.c_int, ctypes.POINTER(wt.MSG), wt.HWND, wt.UINT, wt.UINT)
    dispatch = api('DispatchMessageW', ctypes.c_ssize_t, ctypes.POINTER(wt.MSG))
    timer = api('SetTimer', ctypes.c_size_t, wt.HWND, ctypes.c_size_t, wt.UINT, wt.LPVOID)
    destroy = api('DestroyWindow', wt.BOOL, wt.HWND)
    sx = int('e' in direction) - int('w' in direction)
    sy = int('s' in direction) - int('n' in direction)
    last_dpi = dpi(ctypes.c_void_p(-4))
    window = None
    registered = False
    try:
        window = create(0, 'STATIC', None, 0, 0, 0, 0, 0, ctypes.c_void_p(-3), None, None, None)
        if not window or not timer(window, 1, 32, None):
            return
        registered = register(ctypes.byref(Device(1, 2, 0x100, window)), 1, ctypes.sizeof(Device))
        if not registered:
            return
        packet, msg, point, rect = Packet(), wt.MSG(), wt.POINT(), wt.RECT()
        if not cursor(ctypes.byref(point)):
            return
        px, py = point.x, point.y
        total_x = total_y = 0
        sent = (0, 0)
        last_send = 0
        yield [0, 0]
        while message(ctypes.byref(msg), window, 0, 0) > 0:
            if foreground() != hwnd:
                break
            if msg.message == 0x113:  # WM_TIMER also releases abandoned streams
                if stopped() or not key(1) & 0x8000:
                    break
            elif msg.message == 0xFF:  # WM_INPUT
                size = wt.UINT(ctypes.sizeof(packet))
                count = read(msg.lParam, 0x10000003, ctypes.byref(packet), ctypes.byref(size), ctypes.sizeof(Header))
                dispatch(ctypes.byref(msg))
                if count != ctypes.sizeof(packet) or packet.header.kind != 0:
                    continue
                mouse = packet.mouse
                if not mouse.flags & 1 and clip(ctypes.byref(rect)):
                    # Use the position posted with this packet even when a later
                    # mouse movement has already reached the message queue.
                    x, y = msg.pt.x, msg.pt.y
                    # The arrival packet is already represented by ordinary cursor
                    # travel. Only subsequent outward packets on the wall count.
                    if sx and mouse.dx and px == x and (not rect.left <= x+sx < rect.right or
                                                       not monitor(wt.POINT(x+sx, y), 0)):
                        total_x = max(0, total_x + sx*mouse.dx)
                    if sy and mouse.dy and py == y and (not rect.top <= y+sy < rect.bottom or
                                                       not monitor(wt.POINT(x, y+sy), 0)):
                        total_y = max(0, total_y + sy*mouse.dy)
                    px, py = x, y
                if mouse.buttons & 2:  # RI_MOUSE_LEFT_BUTTON_UP
                    break
            else:
                dispatch(ctypes.byref(msg))
            if sent != (total_x, total_y) and time.monotonic()-last_send >= .008:
                sent = (total_x, total_y)
                last_send = time.monotonic()
                yield list(sent)
        if sent != (total_x, total_y):
            yield [total_x, total_y]
    finally:
        if registered:
            register(ctypes.byref(Device(1, 2, 1, None)), 1, ctypes.sizeof(Device))
        if window:
            destroy(window)
        if last_dpi:
            dpi(last_dpi)
