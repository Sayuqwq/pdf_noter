"""Windows browser-window ownership, native modal file dialogs and Explorer selection."""
import ctypes
from ctypes import wintypes
import os
import sys
import time
import threading
import uuid

if os.name == "nt":
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    user = ctypes.WinDLL("user32", use_last_error=True)
    comdlg = ctypes.WinDLL("comdlg32", use_last_error=True)

    class ProcessEntry(ctypes.Structure):
        _fields_ = [("dwSize", wintypes.DWORD), ("cntUsage", wintypes.DWORD), ("th32ProcessID", wintypes.DWORD),
                    ("th32DefaultHeapID", ctypes.c_size_t), ("th32ModuleID", wintypes.DWORD),
                    ("cntThreads", wintypes.DWORD), ("th32ParentProcessID", wintypes.DWORD),
                    ("pcPriClassBase", ctypes.c_long), ("dwFlags", wintypes.DWORD), ("szExeFile", wintypes.WCHAR * 260)]

    kernel.CreateToolhelp32Snapshot.argtypes = [wintypes.DWORD, wintypes.DWORD]
    kernel.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
    kernel.Process32FirstW.argtypes = [wintypes.HANDLE, ctypes.POINTER(ProcessEntry)]
    kernel.Process32NextW.argtypes = [wintypes.HANDLE, ctypes.POINTER(ProcessEntry)]
    kernel.CloseHandle.argtypes = [wintypes.HANDLE]
    user.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
    user.IsWindow.argtypes = [wintypes.HWND]
    user.PostMessageW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
    user.PostMessageW.restype = wintypes.BOOL
    user.IsWindowEnabled.argtypes = [wintypes.HWND]
    user.IsWindowVisible.argtypes = [wintypes.HWND]
    user.EnableWindow.argtypes = [wintypes.HWND, wintypes.BOOL]
    user.GetClassNameW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
    user.GetWindow.argtypes = [wintypes.HWND, wintypes.UINT]
    user.GetWindow.restype = wintypes.HWND
    CALLBACK = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    user.EnumWindows.argtypes = [CALLBACK, wintypes.LPARAM]

    class OPENFILENAMEW(ctypes.Structure):
        _fields_ = [("lStructSize", wintypes.DWORD), ("hwndOwner", wintypes.HWND), ("hInstance", wintypes.HINSTANCE),
                    ("lpstrFilter", wintypes.LPCWSTR), ("lpstrCustomFilter", wintypes.LPWSTR),
                    ("nMaxCustFilter", wintypes.DWORD), ("nFilterIndex", wintypes.DWORD),
                    ("lpstrFile", wintypes.LPWSTR), ("nMaxFile", wintypes.DWORD),
                    ("lpstrFileTitle", wintypes.LPWSTR), ("nMaxFileTitle", wintypes.DWORD),
                    ("lpstrInitialDir", wintypes.LPCWSTR), ("lpstrTitle", wintypes.LPCWSTR),
                    ("Flags", wintypes.DWORD), ("nFileOffset", wintypes.WORD), ("nFileExtension", wintypes.WORD),
                    ("lpstrDefExt", wintypes.LPCWSTR), ("lCustData", wintypes.LPARAM),
                    ("lpfnHook", ctypes.c_void_p), ("lpTemplateName", wintypes.LPCWSTR),
                    ("pvReserved", ctypes.c_void_p), ("dwReserved", wintypes.DWORD), ("FlagsEx", wintypes.DWORD)]

    comdlg.GetOpenFileNameW.argtypes = [ctypes.POINTER(OPENFILENAMEW)]
    comdlg.GetSaveFileNameW.argtypes = [ctypes.POINTER(OPENFILENAMEW)]
    comdlg.CommDlgExtendedError.restype = wintypes.DWORD


def _register_pdf_reader(hive, executable):
    """Register the portable launcher as a candidate for .pdf in this user's hive."""
    import winreg

    prog_id = "PDFNoter.Document"
    capabilities = r"Software\PDFNoter\Capabilities"
    document = "Software\\Classes\\" + prog_id
    icon = f'"{executable}",0'
    entries = [
        (document, "", "PDF 文档"),
        (document + r"\DefaultIcon", "", icon),
        (document + r"\shell\open\command", "", f'"{executable}" "%1"'),
        (document + r"\Application", "ApplicationName", "页笺 PDF"),
        (capabilities, "ApplicationName", "页笺 PDF"),
        (capabilities, "ApplicationDescription", "PDF 阅读与批注"),
        (capabilities, "ApplicationIcon", icon),
        (capabilities + r"\FileAssociations", ".pdf", prog_id),
        (r"Software\RegisteredApplications", "PDFNoter", capabilities),
    ]
    for path, name, value in entries:
        with winreg.CreateKeyEx(hive, path, 0, winreg.KEY_SET_VALUE) as key:
            winreg.SetValueEx(key, name, 0, winreg.REG_SZ, value)
    with winreg.CreateKeyEx(hive, r"Software\Classes\.pdf\OpenWithProgids", 0, winreg.KEY_SET_VALUE) as key:
        winreg.SetValueEx(key, prog_id, 0, winreg.REG_NONE, b"")


def open_default_pdf_settings():
    if os.name != "nt":
        raise OSError("请在 Windows 版页笺中设置默认 PDF 阅读器。")
    import winreg
    from agent_setup import installation_root

    executable = installation_root() / "PDFNoter.exe"
    if not executable.is_file():
        raise FileNotFoundError("未找到便携目录中的 PDFNoter.exe。")
    _register_pdf_reader(winreg.HKEY_CURRENT_USER, executable)
    ctypes.windll.shell32.SHChangeNotify(0x08000000, 0, None, None)  # SHCNE_ASSOCCHANGED
    url = "ms-settings:defaultapps"
    if sys.getwindowsversion().build >= 22000:
        url += "?registeredAppUser=PDFNoter"
    os.startfile(url)


def reveal_file(path):
    """Open an Explorer folder with the given file selected."""
    if os.name != "nt":
        from pathlib import Path
        import subprocess
        subprocess.Popen(["xdg-open", str(Path(path).resolve().parent)], start_new_session=True)
        return

    ole = ctypes.OleDLL("ole32")
    shell = ctypes.OleDLL("shell32")
    ole.CoInitializeEx.argtypes = [ctypes.c_void_p, wintypes.DWORD]
    ole.CoTaskMemFree.argtypes = [ctypes.c_void_p]
    ole.CoTaskMemFree.restype = None
    ole.CoUninitialize.argtypes = []
    ole.CoUninitialize.restype = None
    shell.SHParseDisplayName.argtypes = [wintypes.LPCWSTR, ctypes.c_void_p, ctypes.POINTER(ctypes.c_void_p),
                                         wintypes.ULONG, ctypes.POINTER(wintypes.ULONG)]
    shell.SHOpenFolderAndSelectItems.argtypes = [ctypes.c_void_p, wintypes.UINT,
                                                 ctypes.POINTER(ctypes.c_void_p), wintypes.DWORD]

    item = ctypes.c_void_p()
    ole.CoInitializeEx(None, 2)  # COINIT_APARTMENTTHREADED on this request thread.
    try:
        shell.SHParseDisplayName(os.fspath(path), None, ctypes.byref(item), 0, None)
        # With a zero item count the absolute PIDL identifies the file to select.
        shell.SHOpenFolderAndSelectItems(item, 0, None, 0)
    finally:
        ole.CoTaskMemFree(item)
        ole.CoUninitialize()


def _process_children():
    snapshot = kernel.CreateToolhelp32Snapshot(2, 0)
    if snapshot == wintypes.HANDLE(-1).value:
        raise ctypes.WinError(ctypes.get_last_error())
    children = {}
    try:
        entry = ProcessEntry(); entry.dwSize = ctypes.sizeof(entry)
        if kernel.Process32FirstW(snapshot, ctypes.byref(entry)):
            while True:
                children.setdefault(entry.th32ParentProcessID, []).append(entry.th32ProcessID)
                if not kernel.Process32NextW(snapshot, ctypes.byref(entry)):
                    break
    finally:
        kernel.CloseHandle(snapshot)
    return children


def descendants(root_pid, children=None):
    if os.name != "nt" or type(root_pid) is not int or root_pid <= 0:
        return set()
    if children is None:
        children = _process_children()
    pids = set()
    pending = [root_pid]
    while pending:
        pid = pending.pop()
        if pid not in pids:
            pids.add(pid)
            pending.extend(children.get(pid, ()))
    return pids


def _owned_browser_processes(launcher_pid, browser_pid):
    if os.name != "nt":
        return set()
    # Both ancestry checks belong to the same instant. Every validation takes
    # a fresh snapshot, including the validation just before a window mutation.
    children = _process_children()
    if browser_pid not in descendants(launcher_pid, children):
        return set()
    return descendants(browser_pid, children)


def window_process(hwnd):
    if os.name != "nt" or not hwnd or not user.IsWindow(hwnd):
        return None
    pid = wintypes.DWORD()
    user.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
    return pid.value or None


def browser_owner(launcher_pid, browser_pid):
    pids = _owned_browser_processes(launcher_pid, browser_pid)
    if not pids:
        return None
    windows = []
    @CALLBACK
    def visit(hwnd, _):
        pid = window_process(hwnd)
        name = ctypes.create_unicode_buffer(256)
        user.GetClassNameW(hwnd, name, len(name))
        if pid in pids and user.IsWindowVisible(hwnd) and not user.GetWindow(hwnd, 4) and name.value == "Chrome_WidgetWin_1":
            windows.append(hwnd)
        return True
    user.EnumWindows(visit, 0)
    return windows[0] if windows else None


def is_browser_owner(hwnd, launcher_pid, browser_pid):
    if window_process(hwnd) not in _owned_browser_processes(launcher_pid, browser_pid):
        return False
    name = ctypes.create_unicode_buffer(256)
    user.GetClassNameW(hwnd, name, len(name))
    return bool(user.IsWindowVisible(hwnd) and not user.GetWindow(hwnd, 4) and name.value == "Chrome_WidgetWin_1")


def desktop_frame_probe():
    """Read global DWM counters; they cannot identify a particular window's presents."""
    u32, u64 = ctypes.c_uint32, ctypes.c_uint64

    class Timing(ctypes.Structure):
        _pack_ = 1  # dwmapi.h packs this ABI on both x86 and x64
        _fields_ = [("cbSize", u32), ("rateRefresh", u32 * 2), ("qpcRefreshPeriod", u64),
                    ("rateCompose", u32 * 2), ("qpcVBlank", u64), ("cRefresh", u64),
                    ("cDXRefresh", u32), ("qpcCompose", u64), ("cFrame", u64),
                    ("cDXPresent", u32), ("cRefreshFrame", u64), ("cFrameSubmitted", u64),
                    ("cDXPresentSubmitted", u32), ("cFrameConfirmed", u64), ("cDXPresentConfirmed", u32),
                    ("cRefreshConfirmed", u64), ("cDXRefreshConfirmed", u32), ("cFramesLate", u64),
                    ("cFramesOutstanding", u32), ("displayedThroughBuffersEmpty", u64 * 21)]

    try:
        get_timing = ctypes.WinDLL("dwmapi").DwmGetCompositionTimingInfo
    except (OSError, AttributeError):
        return None
    get_timing.argtypes = [wintypes.HWND, ctypes.POINTER(Timing)]
    get_timing.restype = ctypes.c_long
    frequency = ctypes.c_longlong()
    kernel.QueryPerformanceFrequency(ctypes.byref(frequency))

    # PERFORMANCE_INFORMATION counts pages. Sample only global headroom, on
    # the existing desktop sampler, without enumerating other applications.
    class PerformanceInfo(ctypes.Structure):
        _fields_ = [("cb", u32), ("commit", ctypes.c_size_t), ("limit", ctypes.c_size_t),
                    ("peak", ctypes.c_size_t), ("physical", ctypes.c_size_t), ("available", ctypes.c_size_t),
                    ("cacheAndKernel", ctypes.c_size_t * 4), ("pageSize", ctypes.c_size_t),
                    ("counts", u32 * 3)]

    perf = getattr(kernel, "K32GetPerformanceInfo", None)
    if perf:
        perf.argtypes = [ctypes.POINTER(PerformanceInfo), u32]
        perf.restype = wintypes.BOOL

    def sample():
        info, now = Timing(), ctypes.c_longlong()
        info.cbSize = ctypes.sizeof(info)
        if get_timing(None, ctypes.byref(info)) != 0:
            return None
        row = {"frame": info.cFrame, "refresh": info.cRefresh}
        memory = PerformanceInfo()
        if perf and perf(ctypes.byref(memory), ctypes.sizeof(memory)) and memory.pageSize:
            row["freePhysicalMiB"] = memory.available * memory.pageSize // 1048576
            row["commitHeadroomMiB"] = max(0, memory.limit - memory.commit) * memory.pageSize // 1048576
        if frequency.value and info.qpcCompose and kernel.QueryPerformanceCounter(ctypes.byref(now)):
            row["composeAgeMs"] = max(0, round((now.value-info.qpcCompose)*1000/frequency.value))
            if info.qpcVBlank:
                row["vblankAgeMs"] = max(0, round((now.value-info.qpcVBlank)*1000/frequency.value))
        return row

    return sample


def file_drag_over_window(hwnd):
    """Check a stalled drag while the Explorer source may still own focus."""
    if not any(user.GetAsyncKeyState(button) & 0x8000 for button in (1, 2)):
        return False
    point, rect = wintypes.POINT(), wintypes.RECT()
    user.ScreenToClient.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.POINT)]
    user.GetClientRect.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.RECT)]
    return bool(user.GetCursorPos(ctypes.byref(point)) and
                user.ScreenToClient(hwnd, ctypes.byref(point)) and
                user.GetClientRect(hwnd, ctypes.byref(rect)) and
                rect.left <= point.x < rect.right and rect.top <= point.y < rect.bottom)


def create_pan_probe(resolve_owner):
    """Probe the owned message loop; inspect mouse movement only while its window is foreground."""
    owner = None
    retry_at = next_beat = 0.
    previous_point = None
    user.GetForegroundWindow.restype = wintypes.HWND
    user.GetAsyncKeyState.argtypes = [ctypes.c_int]
    user.GetAsyncKeyState.restype = ctypes.c_short
    user.GetCursorPos.argtypes = [ctypes.POINTER(wintypes.POINT)]
    user.SendMessageTimeoutW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM,
                                         wintypes.UINT, wintypes.UINT, ctypes.POINTER(ctypes.c_size_t)]
    user.SendMessageTimeoutW.restype = wintypes.LPARAM

    def sample(now):
        nonlocal owner, retry_at, next_beat, previous_point
        if not owner and now >= retry_at:
            retry_at = now + 5
            owner = resolve_owner()
        if not owner:
            return None
        hwnd, _, pid, _ = owner
        if window_process(hwnd) != pid:
            owner = previous_point = None
            return None
        foreground = user.GetForegroundWindow() == hwnd
        held = foreground and bool(user.GetAsyncKeyState(2) & 0x8000)
        if not held:
            previous_point = None
            if now < next_beat:
                return None
        next_beat = now + 5
        row = {"k": "pan" if held else "beat", "bg": int(not foreground)}
        if held and user.GetAsyncKeyState(1) & 0x8000:
            row["chord"] = 1
        point = wintypes.POINT()
        if held and user.GetCursorPos(ctypes.byref(point)):
            current_point = (point.x, point.y)
            if previous_point is not None:
                row["moved"] = int(current_point != previous_point)
            previous_point = current_point
        # WM_NULL tests only the native window message loop, independent of JS.
        reply = ctypes.c_size_t()
        start = time.monotonic()
        row["responded"] = int(bool(user.SendMessageTimeoutW(hwnd, 0, 0, 0, 2, 80, ctypes.byref(reply))))
        row["replyMs"] = round((time.monotonic()-start)*1000)
        return row

    return sample


def restore_owner(hwnd, expected_pid, was_enabled):
    if was_enabled and window_process(hwnd) == expected_pid:
        user.EnableWindow(hwnd, True)


def pick_file(kind, name, owner=0, initial_dir=None, timing=None):
    from native_ui_language import ui_text
    if os.name != "nt":
        raise OSError("Windows file dialog is unavailable")
    if kind == "bookx-folder":
        return pick_folder(owner, initial_dir, timing)
    filename = ctypes.create_unicode_buffer(32768)
    saving = kind in ("save-pdf", "save-copy")
    if kind == "pdf" or saving:
        filename.value = name[:1024]
    archive = kind in ("backup", "ocr-pack")
    filters = ctypes.create_unicode_buffer(ui_text("ZIP 文件" if archive else "PDF 文件") + ("\0*.zip\0\0" if archive else "\0*.pdf\0\0"))
    dialog = OPENFILENAMEW()
    dialog.lStructSize = ctypes.sizeof(dialog)
    dialog.hwndOwner = owner or None
    dialog.lpstrFilter = ctypes.cast(filters, wintypes.LPCWSTR)
    dialog.nFilterIndex = 1
    dialog.lpstrFile = ctypes.cast(filename, wintypes.LPWSTR)
    dialog.nMaxFile = len(filename)
    dialog.lpstrInitialDir = initial_dir
    dialog.lpstrTitle = ui_text({"pdf": "选择原 PDF", "backup": "选择备份", "ocr-pack": "安装离线 OCR 组件", "save-pdf": "选择恢复 PDF 的位置", "save-copy": "另存 PDF 副本"}[kind])
    dialog.lpstrDefExt = "pdf" if saving else None
    # Explorer-style dialog; an existing parent path is required. Open also
    # requires an existing file, save warns before overwriting.
    dialog.Flags = 0x00080000 | 0x00000800 | 0x00000008 | (0x00000002 if saving else 0x00001000)
    function = comdlg.GetSaveFileNameW if saving else comdlg.GetOpenFileNameW
    with _observe_dialog(owner, timing):
        accepted = function(ctypes.byref(dialog))
    if accepted:
        return filename.value
    error = comdlg.CommDlgExtendedError()
    if error:
        raise OSError("Windows file dialog failed (0x%04x)" % error)
    return ""


class _observe_dialog:
    """Measure actual first visibility without installing a global window hook."""
    def __init__(self, owner, timing):
        self.owner, self.timing = owner, timing
        self.stop = threading.Event()

    def __enter__(self):
        self.started = time.perf_counter()
        if self.timing is not None:
            def observe():
                @CALLBACK
                def visit(hwnd, _):
                    if window_process(hwnd) == os.getpid() and user.IsWindowVisible(hwnd):
                        name = ctypes.create_unicode_buffer(128)
                        user.GetClassNameW(hwnd, name, len(name))
                        if name.value == "#32770" and (not self.owner or user.GetWindow(hwnd, 4) == self.owner):
                            self.timing.setdefault("nativeVisibleMs", round((time.perf_counter() - self.started) * 1000, 2))
                            self.stop.set()
                    return True
                while not self.stop.wait(.01):
                    user.EnumWindows(visit, 0)
            self.thread = threading.Thread(target=observe, daemon=True)
            self.thread.start()
        return self

    def __exit__(self, *_):
        self.stop.set()
        if self.timing is not None:
            self.thread.join(.2)
            self.timing["nativeCallMs"] = round((time.perf_counter() - self.started) * 1000, 2)


def pick_folder(owner=0, initial_dir=None, timing=None):
    from native_ui_language import ui_text
    """IFileOpenDialog/FOS_PICKFOLDERS; all COM objects stay on this STA thread."""
    ole = ctypes.OleDLL("ole32")
    shell = ctypes.OleDLL("shell32")
    class GUID(ctypes.Structure):
        _fields_ = [("bytes", ctypes.c_ubyte * 16)]
        def __init__(self, value):
            super().__init__()
            self.bytes[:] = uuid.UUID(value).bytes_le
    def call(pointer, slot, result, arguments, *values):
        table = ctypes.cast(pointer, ctypes.POINTER(ctypes.POINTER(ctypes.c_void_p))).contents
        return ctypes.WINFUNCTYPE(result, ctypes.c_void_p, *arguments)(table[slot])(pointer, *values)
    def checked(hr):
        if hr < 0:
            raise OSError("Windows folder dialog failed (0x%08x)" % (hr & 0xffffffff))
    ole.CoInitializeEx.argtypes = [ctypes.c_void_p, wintypes.DWORD]
    ole.CoCreateInstance.argtypes = [ctypes.POINTER(GUID), ctypes.c_void_p, wintypes.DWORD,
                                   ctypes.POINTER(GUID), ctypes.POINTER(ctypes.c_void_p)]
    ole.CoTaskMemFree.argtypes = [ctypes.c_void_p]
    checked(ole.CoInitializeEx(None, 2))
    dialog, item, display = ctypes.c_void_p(), ctypes.c_void_p(), ctypes.c_void_p()
    try:
        checked(ole.CoCreateInstance(ctypes.byref(GUID("DC1C5A9C-E88A-4DDE-A5A1-60F82A20AEF7")), None, 1,
                                     ctypes.byref(GUID("D57C7288-D4AD-4768-BE02-9D969532D960")), ctypes.byref(dialog)))
        options = wintypes.DWORD()
        checked(call(dialog, 10, ctypes.c_long, [ctypes.POINTER(wintypes.DWORD)], ctypes.byref(options)))
        checked(call(dialog, 9, ctypes.c_long, [wintypes.DWORD], options.value | 0x20 | 0x40 | 0x800 | 0x10000000))
        checked(call(dialog, 17, ctypes.c_long, [wintypes.LPCWSTR], ui_text("选择 BookxNote 笔记目录")))
        if initial_dir:
            shell.SHCreateItemFromParsingName.argtypes = [wintypes.LPCWSTR, ctypes.c_void_p,
                                                         ctypes.POINTER(GUID), ctypes.POINTER(ctypes.c_void_p)]
            hr = shell.SHCreateItemFromParsingName(initial_dir, None,
                ctypes.byref(GUID("43826D1E-E718-42EE-BC55-A1E261C37BFE")), ctypes.byref(item))
            if hr >= 0:
                checked(call(dialog, 12, ctypes.c_long, [ctypes.c_void_p], item))
                call(item, 2, wintypes.ULONG, [])
                item = ctypes.c_void_p()
        with _observe_dialog(owner, timing):
            hr = call(dialog, 3, ctypes.c_long, [wintypes.HWND], owner or None)
        if hr & 0xffffffff == 0x800704C7:
            return ""
        checked(hr)
        checked(call(dialog, 20, ctypes.c_long, [ctypes.POINTER(ctypes.c_void_p)], ctypes.byref(item)))
        checked(call(item, 5, ctypes.c_long, [wintypes.DWORD, ctypes.POINTER(ctypes.c_void_p)],
                     0x80058000, ctypes.byref(display)))
        return ctypes.wstring_at(display)
    finally:
        if display:
            ole.CoTaskMemFree(display)
        if item:
            call(item, 2, wintypes.ULONG, [])
        if dialog:
            call(dialog, 2, wintypes.ULONG, [])
        ole.CoUninitialize()
