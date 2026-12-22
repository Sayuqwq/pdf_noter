"""Browser destinations shared by PDF link extraction and the desktop opener."""
import os
from pathlib import Path
import re
import shutil
import subprocess
from urllib.parse import unquote, urlsplit


BROWSERS = ("system", "chrome", "edge")
_INSTALLED = {"chrome": ("Google Chrome", "Google/Chrome/Application/chrome.exe"),
              "edge": ("Microsoft Edge", "Microsoft/Edge/Application/msedge.exe")}


def browser_url(value):
    if not isinstance(value, str) or not value or len(value) > 16000 or re.search(r'[\x00-\x1f\x7f"\\]', value):
        return None
    try:
        url = urlsplit(value)
        if value != value.strip() or not url.scheme:
            return None
        if url.scheme in ("http", "https"):
            if not url.hostname or any(c.isspace() for c in url.netloc):
                return None
            _ = url.port  # Reject malformed and out-of-range ports.
        elif url.scheme == "file":
            path = unquote(url.path)
            linux_file = (os.name == "posix" and path.startswith("/") and not path.startswith("//")
                          and not re.search(r'[\x00-\x1f\x7f]', path)
                          and Path(path).suffix.lower() in (".htm", ".html", ".pdf"))
            if (url.netloc.lower() not in ("", "localhost") or not linux_file
                    and not re.fullmatch(r'/[A-Za-z]:/[^:\\"<>|?*\x00-\x1f]+', path)):
                return None
        elif url.scheme == "mailto":
            if url.netloc or not url.path:
                return None
        else:
            return None
    except ValueError:
        return None
    return value.replace(" ", "%20")


def installed_browser(browser):
    import winreg

    label, relative = _INSTALLED[browser]
    name = Path(relative).name
    key = r"Software\Microsoft\Windows\CurrentVersion\App Paths" + "\\" + name
    for hive in (winreg.HKEY_CURRENT_USER, winreg.HKEY_LOCAL_MACHINE):
        for view in (winreg.KEY_WOW64_64KEY, winreg.KEY_WOW64_32KEY):
            try:
                with winreg.OpenKey(hive, key, 0, winreg.KEY_READ | view) as handle:
                    value, _ = winreg.QueryValueEx(handle, None)
                path = Path(os.path.expandvars(value.strip('"')))
                if path.is_absolute() and path.name.lower() == name and path.is_file():
                    return path
            except OSError:
                continue
    for env in ("LOCALAPPDATA", "ProgramW6432", "ProgramFiles", "ProgramFiles(x86)"):
        directory = os.environ.get(env)
        if directory:
            path = Path(directory) / relative
            if path.is_file():
                return path
    raise OSError(f"未找到 {label}。请安装该浏览器，或在设置中选择其他浏览器。")


def default_web_browser():
    # Sending file or mailto directly to the shell could start a different
    # application. Give the complete URI (including its fragment) to the browser.
    import ctypes
    from ctypes import wintypes

    query = ctypes.windll.shlwapi.AssocQueryStringW
    query.argtypes = (wintypes.DWORD, wintypes.DWORD, wintypes.LPCWSTR, wintypes.LPCWSTR,
                      wintypes.LPWSTR, ctypes.POINTER(wintypes.DWORD))
    query.restype = ctypes.c_long
    path = ctypes.create_unicode_buffer(32768)
    length = wintypes.DWORD(len(path))
    if query(0x1000, 2, "https", "open", path, ctypes.byref(length)) == 0:  # IS_PROTOCOL, EXECUTABLE
        candidate = Path(path.value)
        if candidate.is_absolute() and candidate.is_file():
            return candidate
    raise OSError("无法定位系统默认浏览器，请在设置中指定 Chrome 或 Edge。")


def launch_with_browser(executable, url):
    # The portable Python 3.8 os.startfile has no arguments parameter.
    import ctypes
    from ctypes import wintypes

    launch = ctypes.windll.shell32.ShellExecuteW
    launch.argtypes = (wintypes.HWND, wintypes.LPCWSTR, wintypes.LPCWSTR, wintypes.LPCWSTR,
                       wintypes.LPCWSTR, ctypes.c_int)
    launch.restype = wintypes.HINSTANCE
    result = launch(None, "open", str(executable), subprocess.list2cmdline([url]), str(executable.parent), 1)
    if (result or 0) <= 32:
        raise OSError(f"浏览器启动失败（Windows 错误 {result or 0}）。")


def open_browser_url(value, browser):
    url = browser_url(value)
    if url is None or browser not in BROWSERS:
        raise ValueError("无效的外部网页链接。")
    if os.name != "nt":
        command = {"system":"xdg-open","chrome":"google-chrome","edge":"microsoft-edge"}[browser]
        executable = shutil.which(command)
        if executable is None:
            raise OSError("未找到 " + command)
        if urlsplit(url).scheme == "file" and Path(unquote(urlsplit(url).path)).suffix.lower() not in (".html",".htm",".pdf"):
            raise ValueError("不支持的本地链接类型。")
        subprocess.Popen([executable, url],start_new_session=True)
        return
    if browser == "system" and urlsplit(url).scheme in ("http", "https"):
        os.startfile(url)
    else:
        executable = default_web_browser() if browser == "system" else installed_browser(browser)
        launch_with_browser(executable, url)
