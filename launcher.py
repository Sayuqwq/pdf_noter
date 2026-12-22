"""Portable PDF Noter launcher and frozen helper entry point."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.request

from sidecar import SIDECAR_VERSION
from owned_process import start_owned_helper
from shell_open import ticket
from ai_bridge import ai_ticket
from window_exit_bridge import WindowExitBridge


FROZEN = bool(getattr(sys, "frozen", False))
RESOURCE_ROOT = Path(__file__).resolve().parent
APP_ROOT = Path(sys.executable).resolve().parent if FROZEN else RESOURCE_ROOT
INSTALL_ROOT = Path(os.environ.get("PDF_NOTER_INSTALL_ROOT") or APP_ROOT) if FROZEN else APP_ROOT
NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0) if os.name == "nt" else 0


def supports_persistent_acls(path):
    if os.name != "nt":
        return True
    import ctypes
    from ctypes import wintypes
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.GetVolumePathNameW.argtypes = [wintypes.LPCWSTR, wintypes.LPWSTR, wintypes.DWORD]
    kernel.GetVolumeInformationW.argtypes = [wintypes.LPCWSTR, wintypes.LPWSTR, wintypes.DWORD,
                                             ctypes.POINTER(wintypes.DWORD), ctypes.POINTER(wintypes.DWORD),
                                             ctypes.POINTER(wintypes.DWORD), wintypes.LPWSTR, wintypes.DWORD]
    volume = ctypes.create_unicode_buffer(32768)
    if not kernel.GetVolumePathNameW(str(Path(path).resolve()), volume, len(volume)):
        raise ctypes.WinError(ctypes.get_last_error())
    flags = wintypes.DWORD()
    if not kernel.GetVolumeInformationW(volume.value, None, 0, None, None, ctypes.byref(flags), None, 0):
        raise ctypes.WinError(ctypes.get_last_error())
    return bool(flags.value & 0x8)  # FILE_PERSISTENT_ACLS


def file_hash(path):
    digest = hashlib.sha256()
    with open(path, "rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def browser_valid(directory, expected):
    required = ("chrome.exe", "chrome.dll", "chrome_elf.dll", "icudtl.dat", "resources.pak",
                "chrome_100_percent.pak", "chrome_200_percent.pak", "v8_context_snapshot.bin")
    try:
        return (all((directory / name).is_file() for name in required) and
                (directory / "locales").is_dir() and
                any(directory.glob("*.manifest")) and
                all(file_hash(directory / name) == digest for name, digest in expected.items()))
    except OSError:
        return False


def grant_browser_acl(directory):
    if os.name != "nt":
        return
    try:
        result = subprocess.run(["icacls.exe", str(directory), "/grant",
                                 "*S-1-15-2-1:(OI)(CI)(RX)", "*S-1-15-2-2:(OI)(CI)(RX)", "/T", "/C"],
                                stdout=subprocess.PIPE, stderr=subprocess.STDOUT, creationflags=NO_WINDOW)
    except OSError as error:
        raise RuntimeError("无法设置随附浏览器的访问权限。") from error
    if result.returncode != 0:
        raise RuntimeError("无法设置随附浏览器的访问权限：" + result.stdout.decode(errors="replace")[-2000:])


def browser_cache_candidates():
    local = os.environ.get("LOCALAPPDATA")
    if local:
        yield Path(local) / "Temp" / "PDFNoter" / "browser-cache"
    if os.name == "nt":
        # A portable wrapper may redirect LOCALAPPDATA to an exFAT drive.
        # Ask Windows for this user's actual local folder independently.
        import ctypes
        from ctypes import wintypes
        folder = ctypes.create_unicode_buffer(32768)
        get_folder = ctypes.WinDLL("shell32").SHGetFolderPathW
        get_folder.argtypes = [wintypes.HWND, ctypes.c_int, wintypes.HANDLE, wintypes.DWORD, wintypes.LPWSTR]
        if get_folder(None, 0x001c, None, 0, folder) == 0 and folder.value:
            yield Path(folder.value) / "Temp" / "PDFNoter" / "browser-cache"
    for variable in ("TEMP", "TMP"):
        if os.environ.get(variable):
            yield Path(os.environ[variable]) / "PDFNoter" / "browser-cache"


def browser_cache_directory(candidates):
    attempts = []
    for candidate in dict.fromkeys(candidates):
        try:
            # Probe an existing ancestor before creating a cache on this volume.
            ancestor = next(p for p in (candidate, *candidate.parents) if p.exists())
            if not supports_persistent_acls(ancestor):
                attempts.append(str(candidate) + "（不支持 ACL）")
                continue
            candidate.mkdir(parents=True, exist_ok=True)
            return candidate
        except (StopIteration, OSError) as error:
            attempts.append(str(candidate) + "（" + str(error) + "）")
    raise RuntimeError("Chromium 的沙箱需要可写且支持 Windows 访问控制的缓存目录。"
                       "请将当前用户的 TEMP 指向可写的 NTFS 目录后重试。已检查 " + "、".join(attempts))


def staged_browser(browser, cache_root=None):
    """Copy bundled Chromium to a private ACL-capable cache without modifying it."""
    source = Path(browser).parent
    try:
        expected = {name: file_hash(source / name) for name in ("chrome.exe", "chrome.dll")}
    except OSError as error:
        raise RuntimeError("随附浏览器文件不完整。") from error
    if not browser_valid(source, expected):
        raise RuntimeError("随附浏览器文件不完整。")
    cache_root = browser_cache_directory(browser_cache_candidates() if cache_root is None else [Path(cache_root)])
    key = hashlib.sha256((expected["chrome.exe"] + expected["chrome.dll"]).encode("ascii")).hexdigest()
    for candidate in cache_root.glob(key + "*"):
        if candidate.is_dir() and browser_valid(candidate, expected):
            grant_browser_acl(candidate)
            return candidate / "chrome.exe"
    import tempfile
    temporary = Path(tempfile.mkdtemp(prefix=".staging-", dir=str(cache_root)))
    try:
        shutil.copytree(source, temporary, dirs_exist_ok=True)
        if not browser_valid(temporary, expected):
            raise RuntimeError("浏览器缓存校验失败。")
        grant_browser_acl(temporary)
        destination = cache_root / key
        if destination.exists():
            if browser_valid(destination, expected):
                grant_browser_acl(destination)
                return destination / "chrome.exe"
            destination = cache_root / (key + "-" + secrets.token_hex(8))
        try:
            os.rename(str(temporary), str(destination))
        except OSError:
            if browser_valid(destination, expected):
                grant_browser_acl(destination)
                return destination / "chrome.exe"
            raise
        return destination / "chrome.exe"
    finally:
        if temporary.exists() and temporary.resolve().parent==cache_root.resolve() and temporary.name.startswith('.staging-'):
            shutil.rmtree(temporary)


def helper_command(*args):
    return ([sys.executable] if FROZEN else [sys.executable, str(RESOURCE_ROOT / "launcher.py")]) + list(args)


def server_command(data, token, instance, gate=None):
    args = ["--server", "--port", "0", "--data-dir", str(data), "--owner-token=" + token,
            "--owner-pid", str(os.getpid()), "--instance-id", instance]
    if gate is not None:
        args += ["--startup-gate", str(gate)]
    return helper_command(*args)


def launch_browser(args, **options):
    # The frozen bootloader changes the DLL search directory, which external
    # programs inherit. Restore it immediately after creating the browser.
    if not FROZEN or os.name != "nt":
        return subprocess.Popen(args, **options)
    import ctypes
    from ctypes import wintypes
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.GetDllDirectoryW.argtypes = [wintypes.DWORD, wintypes.LPWSTR]
    kernel.GetDllDirectoryW.restype = wintypes.DWORD
    kernel.SetDllDirectoryW.argtypes = [wintypes.LPCWSTR]
    size = kernel.GetDllDirectoryW(0, None)
    buffer = ctypes.create_unicode_buffer(size) if size else None
    if buffer is not None and not kernel.GetDllDirectoryW(size, buffer):
        raise ctypes.WinError(ctypes.get_last_error())
    previous = buffer.value if buffer is not None else None
    if not kernel.SetDllDirectoryW(None):
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        return subprocess.Popen(args, **options)
    finally:
        if not kernel.SetDllDirectoryW(previous):
            raise ctypes.WinError(ctypes.get_last_error())


def apply_browser_gpu_preference(browser, preference="high-performance"):
    """Set only the GPU field for the bundled executable in this user's preferences."""
    import winreg
    field = "GpuPreference=" + {"high-performance": "2", "power-saving": "1"}[preference]
    path = r"Software\Microsoft\DirectX\UserGpuPreferences"
    with winreg.CreateKeyEx(winreg.HKEY_CURRENT_USER, path, 0,
                            winreg.KEY_QUERY_VALUE | winreg.KEY_SET_VALUE) as key:
        try:
            current, kind = winreg.QueryValueEx(key, str(browser))
        except FileNotFoundError:
            current, kind = "", winreg.REG_SZ
        if kind != winreg.REG_SZ:
            raise ValueError("unexpected registry value type %s" % kind)
        updated, matches = re.subn(r"(?:^|(?<=;))\s*GpuPreference\s*=[^;]*",
                                   field, current, flags=re.IGNORECASE)
        if not matches:
            separator = ";" if current and not current.endswith(";") else ""
            updated = current + separator + field + ";"
        if updated == current:
            return "already set"
        winreg.SetValueEx(key, str(browser), 0, winreg.REG_SZ, updated)
        return "applied"


def health(url):
    with urllib.request.urlopen(url + "/api/health", timeout=2) as response:
        return json.load(response)


def compatible(runtime):
    try:
        port = runtime["port"]
        if type(port) is not int or not 1 <= port <= 65535:
            return False
        if runtime.get("apiVersion") != 14 or runtime.get("sidecarVersion") != SIDECAR_VERSION or not runtime.get("instanceId"):
            return False
        result = health("http://127.0.0.1:%d" % port)
        return (result.get("application") == "pdf-noter" and result.get("apiVersion") == 14 and
                result.get("sidecarVersion") == SIDECAR_VERSION and result.get("translationLayoutVersion") == 3 and
                result.get("clipboardFilesVersion") == 1 and result.get("translationTransferVersion") == 1 and result.get("desktopInputVersion") == 1 and result.get("interactionDiagnosticsVersion") == 2 and
                result.get("viewCanvasScaleRange") == [.04, 8] and result.get("cleanGridZoomVersion") == 1 and
                result.get("instanceId") == runtime["instanceId"])
    except (OSError, ValueError, KeyError, TypeError, urllib.error.URLError):
        return False


class InstanceLock:
    def __init__(self, path):
        self.owner_path = path.with_name("launcher-owner.json")
        self.stream = open(path, "a+b")
        self.stream.seek(0, os.SEEK_END)
        if self.stream.tell() == 0:
            self.stream.write(b"0")
            self.stream.flush()

    def acquire(self):
        try:
            self.stream.seek(0)
            if os.name == "nt":
                import msvcrt
                msvcrt.locking(self.stream.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(self.stream.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            return True
        except OSError:
            return False

    def close(self):
        self.stream.close()

    def set_owner(self, runtime_path=None):
        record = {"pid": os.getpid()}
        if runtime_path is not None:
            record["runtimePath"] = str(runtime_path)
        write_runtime(self.owner_path, record)

    def owner(self):
        return read_runtime(self.owner_path).get("pid")


def foreground_browser(root_pid):
    """Find a visible top-level window belonging to Chrome or its descendants."""
    if os.name != "nt" or not isinstance(root_pid, int):
        return False
    import ctypes
    from ctypes import wintypes
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    user = ctypes.WinDLL("user32", use_last_error=True)
    class ProcessEntry(ctypes.Structure):
        _fields_ = [("dwSize", wintypes.DWORD), ("cntUsage", wintypes.DWORD), ("th32ProcessID", wintypes.DWORD),
                    ("th32DefaultHeapID", ctypes.c_size_t), ("th32ModuleID", wintypes.DWORD),
                    ("cntThreads", wintypes.DWORD), ("th32ParentProcessID", wintypes.DWORD),
                    ("pcPriClassBase", ctypes.c_long), ("dwFlags", wintypes.DWORD), ("szExeFile", wintypes.WCHAR * 260)]
    kernel.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
    kernel.Process32FirstW.argtypes = [wintypes.HANDLE, ctypes.POINTER(ProcessEntry)]
    kernel.Process32NextW.argtypes = [wintypes.HANDLE, ctypes.POINTER(ProcessEntry)]
    kernel.CloseHandle.argtypes = [wintypes.HANDLE]
    snapshot = kernel.CreateToolhelp32Snapshot(2, 0)
    parents = []
    if snapshot != wintypes.HANDLE(-1).value:
        entry = ProcessEntry(); entry.dwSize = ctypes.sizeof(entry)
        if kernel.Process32FirstW(snapshot, ctypes.byref(entry)):
            while True:
                parents.append((entry.th32ProcessID, entry.th32ParentProcessID))
                if not kernel.Process32NextW(snapshot, ctypes.byref(entry)):
                    break
        kernel.CloseHandle(snapshot)
    pids = {root_pid}
    while True:
        found = {pid for pid, parent in parents if parent in pids} - pids
        if not found:
            break
        pids.update(found)
    windows = []
    callback_type = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    user.EnumWindows.argtypes = [callback_type, wintypes.LPARAM]
    user.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
    user.IsWindowVisible.argtypes = [wintypes.HWND]
    user.GetWindow.argtypes = [wintypes.HWND, wintypes.UINT]
    user.GetWindow.restype = wintypes.HWND
    user.ShowWindow.argtypes = [wintypes.HWND, ctypes.c_int]
    user.SetForegroundWindow.argtypes = [wintypes.HWND]
    @callback_type
    def visit(hwnd, _):
        pid = wintypes.DWORD()
        user.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
        name = ctypes.create_unicode_buffer(128)
        user.GetClassNameW(hwnd,name,len(name))
        if pid.value in pids and name.value == "Chrome_WidgetWin_1" and user.IsWindowVisible(hwnd) and not user.GetWindow(hwnd, 4):
            windows.append(hwnd)
        return True
    user.EnumWindows(visit, 0)
    if not windows:
        return False
    user.IsIconic.argtypes = [wintypes.HWND]
    if user.IsIconic(windows[0]):
        user.ShowWindow(windows[0], 9)  # Only restore minimized windows; preserve fullscreen/maximized state.
    user.AllowSetForegroundWindow(root_pid)
    user.GetLastActivePopup.argtypes = [wintypes.HWND]
    user.GetLastActivePopup.restype = wintypes.HWND
    popup = user.GetLastActivePopup(windows[0])
    target = popup if popup and user.IsWindowVisible(popup) else windows[0]
    user.GetForegroundWindow.restype = wintypes.HWND
    return bool(user.SetForegroundWindow(target) or user.GetForegroundWindow() == target)


def browser_feature_flags(windows):
    disabled = ["msEdgeMouseGestureSupported", "msEdgeMouseGestureDefaultEnabled"]
    if windows:
        # Chromium 156 can enable this via its WebGPUSupportMetrics field trial.
        # The optional D3D12 adapter enumeration runs on the GPU main thread,
        # even with Graphite off. Scheduling it early does not guarantee a skip.
        disabled.append("CollectWebGPUSupportMetrics")
    return ["--disable-features=" + ",".join(disabled),
            "--enable-features=kEdgeMouseGestureDisabledInCN"]


def browser_display_mode(graphics, windows):
    if windows and isinstance(graphics, dict):
        # Disabling DirectComposition alone still presents through ANGLE/D3D.
        # Software composition also needs the redirection surface on Windows.
        if graphics.get("renderer") == "software":
            return "software", ["--disable-gpu", "--disable-direct-composition"]
        if graphics.get("directComposition") is False:
            flags = ["--disable-direct-composition"]
            if graphics.get("skiaGraphite") is False:
                flags.append("--disable-skia-graphite")
            if graphics.get("rasterization") == "gpu":
                return "window-surface", flags
            # On the compatibility path, rastering newly scaled text and marks
            # can block the GPU command queue. Composite the worker tiles on GPU.
            return "window-surface-cpu-raster", [*flags, "--disable-gpu-rasterization"]
    return "default", []


def read_runtime(path):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


def write_runtime(path, runtime):
    import tempfile
    staged = None
    try:
        with tempfile.NamedTemporaryFile("w", encoding="utf-8", dir=str(path.parent), delete=False) as out:
            staged = Path(out.name)
            json.dump(runtime, out)
            out.flush(); os.fsync(out.fileno())
        # Explorer can start several launchers while this file is being
        # published. A concurrent Windows reader may briefly hold the target.
        for attempt in range(10):
            try:
                os.replace(str(staged), str(path))
                break
            except PermissionError:
                if attempt == 9:
                    raise
                time.sleep(.03)
    finally:
        if staged is not None:
            staged.unlink(missing_ok=True)


def show_error(message, log_path, *details):
    from native_ui_language import load_preference, ui_text
    load_preference(Path(log_path).parent)
    text = ui_text("PDF Noter 启动失败：{0}\n日志：{1}", ui_text(message, *details), log_path)
    if os.name == "nt":
        import ctypes
        ctypes.windll.user32.MessageBoxW(None, text, "PDF Noter", 0x10)
    elif sys.stderr is not None:
        print(text, file=sys.stderr)


def publish_files(url, publish_token, paths):
    payload = {"token": publish_token, "requestId": secrets.token_hex(16), "paths": paths}
    request = urllib.request.Request(url + "/api/window/open-files", data=json.dumps(payload).encode("utf-8"),
                                     headers={"X-Pdf-Noter": "1", "Content-Type": "application/json"})
    with urllib.request.urlopen(request, timeout=8) as response:
        if json.load(response).get("ok") is not True:
            raise RuntimeError("阅读器未确认接收所选 PDF。")


def has_reader_window(runtime):
    from native_windows import browser_owner
    return bool(browser_owner(runtime["ownerPID"], runtime["browserPID"]))


def acquire_or_forward(lock, runtime_path, paths, handoff_only=False):
    """Take ownership, or forward to the running desktop, including another installation."""
    deadline = time.monotonic() + 90
    while not lock.acquire():
        if runtime_path is None:
            record = read_runtime(lock.owner_path)
            pointer = record.get("runtimePath")
            runtime = read_runtime(Path(pointer)) if pointer else {}
        else:
            runtime = read_runtime(runtime_path)
        if runtime.get("browserPID") and runtime.get("ownerPID") == lock.owner() and compatible(runtime):
            if not paths:
                if foreground_browser(runtime["browserPID"]):
                    return False
            elif handoff_only and not has_reader_window(runtime):
                pass  # The service can still answer requests after the browser window has closed.
            elif runtime.get("shellOpenToken"):
                focused = foreground_browser(runtime["browserPID"])
                try:
                    publish_files("http://127.0.0.1:%d" % runtime["port"], runtime["shellOpenToken"], paths)
                except urllib.error.HTTPError as error:
                    if not handoff_only or error.code != 503:
                        raise
                    # The closing inbox explicitly refused this request. Wait for its owner to exit.
                else:
                    if not focused:
                        foreground_browser(runtime["browserPID"])
                    return False
            elif not runtime.get("shellOpenStarting"):
                raise RuntimeError("当前窗口的版本不支持从资源管理器打开 PDF。请保存并关闭旧窗口，再双击文件。")
        if time.monotonic() >= deadline:
            raise RuntimeError("已有实例正在运行，但尚未准备好接收文件。")
        time.sleep(.15)
    return True


def run_app(args):
    data = Path(args.data_dir).resolve() if args.data_dir else INSTALL_ROOT / "data"
    data.mkdir(parents=True, exist_ok=True)
    log_path = data / "launcher.log"
    runtime_path = data / "server-runtime.json"
    tabs_path = data / "last-window-tabs.json"
    from shell_open import desktop_registry
    desktop_dir = desktop_registry()
    desktop_dir.mkdir(parents=True, exist_ok=True)
    desktop = InstanceLock(desktop_dir / "desktop.lock")
    lock = InstanceLock(data / "launcher.lock")
    handoff_only = os.environ.pop("PDF_NOTER_HANDOFF_ONLY", "") == "1"
    try:
        if not acquire_or_forward(desktop, None, args.pdf_paths, handoff_only):
            desktop.close()
            lock.close()
            return 0
        if handoff_only:
            # The visible desktop closed between the host choosing a slot and this process
            # acquiring ownership. Let the stable entry re-read the queue with the original argv.
            desktop.close()
            lock.close()
            return 75
        desktop.set_owner(runtime_path)
        if not acquire_or_forward(lock, runtime_path, args.pdf_paths):
            desktop.close()
            lock.close()
            return 0
        lock.set_owner()
    except Exception:
        desktop.close()
        lock.close()
        raise
    server = None
    exit_bridge = None
    url = None
    token = secrets.token_urlsafe(32)
    instance = secrets.token_hex(16)
    gate = data / (".server-start-" + instance)
    gate_released = False
    try:
        if args.browser and FROZEN:
            raise RuntimeError("便携版只能使用随附浏览器。")
        bundled_browser = APP_ROOT / "browser" / "chrome.exe"
        browser = Path(args.browser).resolve() if args.browser else bundled_browser
        if not browser.is_file():
            raise RuntimeError("找不到随附浏览器：%s" % browser)
        staged = False
        if not args.browser:
            if not supports_persistent_acls(browser.parent):
                browser = staged_browser(browser)
                staged = True
            else:
                grant_browser_acl(browser.parent)
            browser = browser.resolve()
        with open(log_path, "a", encoding="utf-8") as log:
            log.write("browser=%s staged=%s\n" % (browser, staged))
        with open(data / "server.log", "ab") as stdout, open(data / "server-error.log", "ab") as stderr:
            server = start_owned_helper(server_command(data, token, instance, gate),
                                      stdout=stdout, stderr=stderr, creationflags=NO_WINDOW, cwd=str(APP_ROOT))
        for _ in range(120):
            if server.poll() is not None:
                raise RuntimeError("本地服务提前退出，请查看 server-error.log。")
            runtime = read_runtime(runtime_path)
            if not gate_released and runtime.get("pid") == server.pid and runtime.get("ownerPID") == os.getpid() and runtime.get("instanceId") == instance:
                gate.touch(exist_ok=False)
                gate_released = True
            if runtime.get("pid") == server.pid and runtime.get("ownerPID") == os.getpid() and compatible(runtime):
                url = "http://127.0.0.1:%d" % runtime["port"]
                break
            time.sleep(.25)
        if not url:
            with open(log_path, "a", encoding="utf-8") as log:
                log.write("service startup timed out: child=%s, reported=%s, owner=%s, gate=%s, api=%s\n" %
                          (server.pid, runtime.get("pid"), runtime.get("ownerPID"), gate_released, runtime.get("apiVersion")))
            raise RuntimeError("本地服务启动超时，请查看启动日志。")
        publish_token = ticket(token, "publish")
        if args.pdf_paths:
            publish_files(url, publish_token, args.pdf_paths)
        profile = data / "browser-profile"
        profile.mkdir(parents=True, exist_ok=True)
        def exit_error(message):
            with open(log_path, "a", encoding="utf-8") as stream:
                stream.write("window-exit: %s\n" % message)
        exit_bridge = WindowExitBridge(url, RESOURCE_ROOT / "native" / "close_guard.dll",
                                       report_error=exit_error, open_files_token=ticket(token, "receive"),
                                       ai_window_token=ai_ticket(token, "window"), previous_tabs=read_runtime(tabs_path),
                                       reader_token=ticket(token, "desktop-input"), restore_after_update=args.restore_update_tabs)
        browser_args = [str(browser), "--app=" + exit_bridge.startup_url, "--window-size=1440,1000", "--user-data-dir=" + str(profile),
                        "--disable-background-mode", "--no-first-run", "--no-default-browser-check", "--disable-infobars",
                        *browser_feature_flags(os.name == "nt")]
        graphics = read_runtime(data / "display-compatibility.json")
        display_mode, display_flags = browser_display_mode(graphics, os.name == "nt")
        browser_args.extend(display_flags)
        if os.name == "nt":
            # Keep the early no-host shortcut. The independent feature gate
            # above also protects runs where the BEST_EFFORT task starts late.
            browser_args.extend(["--disable-gpu-early-init", "--collect-dawn-info-eagerly"])
        with open(log_path, "a", encoding="utf-8") as log:
            log.write("browser display mode=%s\n" % display_mode)
            if "--disable-skia-graphite" in display_flags:
                log.write("browser compatibility: requested Skia Graphite off\n")
            if os.name == "nt" and not args.browser:
                log.write("browser compatibility: CollectWebGPUSupportMetrics disabled\n")
                preference = ("power-saving" if isinstance(graphics, dict) and
                              graphics.get("gpuPreference") == "power-saving" else "high-performance")
                try:
                    result = apply_browser_gpu_preference(browser, preference)
                except (OSError, ValueError) as error:
                    result = "unavailable: %s" % error
                log.write("Windows %s GPU preference: %s\n" % (preference, result))
        browser_args.extend(exit_bridge.browser_arguments)
        if args.debug_port is not None:
            browser_args.append("--remote-debugging-port=%d" % args.debug_port)
        with open(data / "browser.log", "ab") as log:
            browser_process = launch_browser(browser_args, stdout=log, stderr=log, cwd=str(APP_ROOT), **exit_bridge.process_options())
        if args.pdf_paths and os.name == "nt":
            import ctypes
            ctypes.windll.user32.AllowSetForegroundWindow(browser_process.pid)
        runtime["browserPID"] = browser_process.pid
        runtime["displayPresentation"] = display_mode
        runtime["bundledBrowser"] = str(bundled_browser)
        runtime["actualBrowser"] = str(browser)
        runtime["browserStaged"] = staged
        runtime["shellOpenStarting"] = True
        write_runtime(runtime_path, runtime)
        try:
            external_trace = args.debug_port is not None and os.environ.get("PDF_NOTER_EXTERNAL_TRACE") == "1"
            exit_bridge.start(browser_process, frame_probe=None if external_trace else (data / "diagnostics", instance))
        except Exception as error:
            exit_error(str(error))
            if exit_bridge.abort_startup():
                raise
            acknowledge_update(args)
            # Navigation might already have exposed editable documents. Keep
            # the owned service/guard alive; never kill an uncertain live view.
            show_error("退出保护初始化未完成，请保存并正常关闭当前窗口后重试。{0}", log_path, error)
            browser_process.wait()
            return 1
        acknowledge_update(args)
        runtime.pop("shellOpenStarting")
        runtime["shellOpenToken"] = publish_token
        runtime["aiClientToken"] = ai_ticket(token, "client")
        try:
            write_runtime(runtime_path, runtime)
        except OSError as error:
            # The app is already editable. Keep its service alive even if the
            # handoff for subsequent Explorer invocations cannot be published.
            exit_error(str(error))
            show_error("当前窗口已打开，但无法接收新的资源管理器请求。{0}", log_path, error)
        # Publish only after this owned window actually exits. Reload, Cancel,
        # a rejected close and a crashed browser leave the previous set intact.
        if browser_process.wait() == 0 and exit_bridge.approved_tabs is not None:
            try:
                write_runtime(tabs_path, exit_bridge.approved_tabs)
                if FROZEN and exit_bridge.restart_requested and (INSTALL_ROOT/".pdfnoter-updates/hosts-installed").is_file():
                    arguments = [sys.executable, "--wait-update-restart", "--data-dir", str(data)]
                    if args.debug_port:
                        arguments.extend(["--debug-port", str(args.debug_port)])
                    subprocess.Popen(arguments, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                     stderr=subprocess.DEVNULL, creationflags=NO_WINDOW, close_fds=True)
            except OSError as error:
                exit_error("Could not write closing tabs: %s" % error)
                show_error("未能记录本次关闭时的标签页：{0}", log_path, error)
        return 0
    finally:
        if exit_bridge is not None:
            exit_bridge.close()
        if server is not None and server.poll() is None and not url:
            # Before the runtime is published serve_forever has not started;
            # after publication, use only the authenticated graceful shutdown.
            runtime = read_runtime(runtime_path)
            if (runtime.get("pid") == server.pid and runtime.get("ownerPID") == os.getpid() and
                    runtime.get("instanceId") == instance and compatible(runtime)):
                url = "http://127.0.0.1:%d" % runtime["port"]
            elif not gate_released:
                server.terminate()
                server.wait()
        if server is not None and server.poll() is None and url:
            try:
                request = urllib.request.Request(url + "/api/shutdown", data=json.dumps({"token": token}).encode(),
                                                 headers={"X-Pdf-Noter": "1", "Content-Type": "application/json"}, method="POST")
                with urllib.request.urlopen(request, timeout=10) as response:
                    response.read()
                server.wait()
            except (OSError, urllib.error.URLError):
                pass  # Never kill a process that may be completing writes.
        gate.unlink(missing_ok=True)
        lock.close()
        desktop.close()


def acknowledge_update(args):
    marker = getattr(args, "update_ready", None)
    if marker is not None:
        marker.touch()


def main(argv=None):
    parser = argparse.ArgumentParser()
    parser.add_argument("--server", action="store_true")
    parser.add_argument("--note-sync-worker", action="store_true")
    parser.add_argument("--file-dialog", nargs=2, metavar=("KIND", "NAME"))
    parser.add_argument("--file-dialog-kind")
    parser.add_argument("--file-dialog-name")
    parser.add_argument("--picker-worker")
    parser.add_argument("--translation-worker")
    parser.add_argument("--picker-token")
    parser.add_argument("--result-file")
    parser.add_argument("--owner-hwnd", type=int)
    parser.add_argument("--launcher-pid", type=int)
    parser.add_argument("--browser-pid", type=int)
    parser.add_argument("--data-dir")
    parser.add_argument("--browser")
    parser.add_argument("--debug-port", type=int)
    parser.add_argument("--diagnostics", action="store_true")
    parser.add_argument("--wait-update-restart", action="store_true")
    parser.add_argument("--restore-update-tabs", action="store_true")
    args, remaining = parser.parse_known_args(argv)
    if args.note_sync_worker:
        from note_sync_worker import main as run_sync_worker
        return run_sync_worker(["--data-dir", args.data_dir or str(INSTALL_ROOT / "data")])
    if args.wait_update_restart:
        if not FROZEN or not (INSTALL_ROOT/".pdfnoter-updates/hosts-installed").is_file():
            return 1
        deadline = time.monotonic()+90
        while time.monotonic() < deadline:
            try:
                with (INSTALL_ROOT/".pdfnoter-updates/reader.use").open("r+b"):
                    pass
                break
            except PermissionError:
                time.sleep(.15)
        else:
            return 1
        command = [str(INSTALL_ROOT/"PDFNoter.exe"), "--restore-update-tabs"]
        if args.data_dir:
            command.extend(["--data-dir", args.data_dir])
        if args.debug_port:
            command.extend(["--debug-port", str(args.debug_port)])
        subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                         stderr=subprocess.DEVNULL, creationflags=NO_WINDOW, close_fds=True)
        return 0
    if args.translation_worker:
        import translation_worker
        return translation_worker.worker_main(args.translation_worker)
    if args.picker_worker:
        import picker_worker
        return picker_worker.worker_main(args.picker_worker, args.picker_token)
    if args.server:
        if FROZEN:
            data=Path(args.data_dir) if args.data_dir else INSTALL_ROOT/'data'
            data.mkdir(parents=True,exist_ok=True)
            sys.stdout=open(data/'server.log','a',encoding='utf-8',buffering=1)
            sys.stderr=open(data/'server-error.log','a',encoding='utf-8',buffering=1)
        import server
        server_args = remaining + (["--data-dir", args.data_dir] if args.data_dir else [])
        try:
            return server.main(server_args)
        except Exception:
            import traceback
            traceback.print_exc();return 1
    if args.file_dialog or args.file_dialog_kind is not None or args.file_dialog_name is not None:
        if not args.result_file:
            parser.error("--result-file is required for --file-dialog")
        if args.file_dialog:
            if args.file_dialog_kind is not None or args.file_dialog_name is not None:
                parser.error("file dialog argument forms cannot be combined")
            kind, name = args.file_dialog
        else:
            if args.file_dialog_kind is None or args.file_dialog_name is None:
                parser.error("--file-dialog-kind and --file-dialog-name are required")
            kind, name = args.file_dialog_kind, args.file_dialog_name
        if remaining:
            parser.error("unrecognized arguments: " + " ".join(remaining))
        import file_dialog
        try:
            return file_dialog.main(kind, name, result_file=args.result_file,
                                    owner_hwnd=args.owner_hwnd, launcher_pid=args.launcher_pid, browser_pid=args.browser_pid)
        except Exception:
            return 1  # A windowed helper must never display PyInstaller's traceback dialog.
    # The server and picker parse their own arguments above. Only the ordinary
    # app invocation interprets positional arguments as files from Explorer.
    files_parser = argparse.ArgumentParser(add_help=False)
    files_parser.add_argument("pdfs", nargs="*")
    files = files_parser.parse_args(remaining).pdfs
    args.pdf_paths = [os.path.abspath(path) for path in files]
    args.update_ready = None
    ready = os.environ.pop("PDF_NOTER_UPDATE_READY", "")
    if FROZEN and ready:
        import re
        marker = Path(ready)
        if marker.parent == INSTALL_ROOT / ".pdfnoter-updates" and re.fullmatch("boot-[a-f0-9]{32}", marker.name):
            args.update_ready = marker
    if args.debug_port is not None and not 1 <= args.debug_port <= 65535:
        parser.error("invalid debug port")
    if args.diagnostics:
        import importlib.util
        dependencies = {}
        for name in ("fitz", "PIL", "tkinter"):
            try:
                spec = importlib.util.find_spec(name)
                dependencies[name] = spec.origin if spec else None
            except (ImportError, ValueError):
                dependencies[name] = None
        report = {"appRoot": str(APP_ROOT), "resourceRoot": str(RESOURCE_ROOT), "frozen": FROZEN,
                  "executable": sys.executable, "browser": str(APP_ROOT / "browser" / "chrome.exe"),
                  "bundledBrowser": str(APP_ROOT / "browser" / "chrome.exe"),
                  "dependencies": dependencies}
        if args.result_file:
            Path(args.result_file).write_text(json.dumps(report, ensure_ascii=False), encoding="utf-8")
        elif sys.stdout is not None:
            print(json.dumps(report, ensure_ascii=False))
        return 0
    try:
        return run_app(args)
    except Exception as error:
        log_path = (Path(args.data_dir).resolve() if args.data_dir else INSTALL_ROOT / "data") / "launcher.log"
        try:
            log_path.parent.mkdir(parents=True, exist_ok=True)
            with open(log_path, "a", encoding="utf-8") as log:
                import traceback
                traceback.print_exc(file=log)
        except OSError:
            pass
        if args.update_ready is None or args.update_ready.exists():
            show_error(str(error), log_path)
        return 1


if __name__ == "__main__":
    import multiprocessing
    multiprocessing.freeze_support()
    sys.exit(main())
