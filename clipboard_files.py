"""Import only image files explicitly copied from Windows Explorer."""
import ctypes
from ctypes import wintypes
import os
from pathlib import Path
import time

from pdf_backend import ApiError

IMAGE_TYPES = {".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
               ".webp": "image/webp", ".svg": "image/svg+xml"}
CF_HDROP = 15


def read_file_list(owner):
    if os.name != "nt":
        return []
    user = ctypes.WinDLL("user32", use_last_error=True)
    if not user.IsClipboardFormatAvailable(CF_HDROP):
        return []
    user.GetForegroundWindow.restype = wintypes.HWND
    window = owner()
    if not window or not window[3] or window[0] != user.GetForegroundWindow():
        raise ApiError("请回到 PDF Noter 窗口后再粘贴文件。", 409)
    user.OpenClipboard.argtypes = [wintypes.HWND]
    user.GetClipboardData.argtypes = [wintypes.UINT]
    user.GetClipboardData.restype = wintypes.HANDLE
    user.GetClipboardSequenceNumber.restype = wintypes.DWORD
    shell = ctypes.WinDLL("shell32", use_last_error=True)
    query = shell.DragQueryFileW
    query.argtypes = [wintypes.HANDLE, wintypes.UINT, wintypes.LPWSTR, wintypes.UINT]
    query.restype = wintypes.UINT
    sequence = user.GetClipboardSequenceNumber()
    for attempt in range(6):
        if user.OpenClipboard(None):
            break
        if attempt < 5:
            time.sleep(.015)
    else:
        raise ApiError("剪贴板正被使用，请再粘贴一次。", 409)
    try:
        if user.GetClipboardSequenceNumber() != sequence:
            raise ApiError("剪贴板内容已变化，请再粘贴一次。", 409)
        handle = user.GetClipboardData(CF_HDROP)
        if not handle:
            raise ApiError("无法读取剪贴板中的文件列表。")
        count = query(handle, 0xffffffff, None, 0)
        if count > 2048:
            raise ApiError("一次最多读取 2048 个剪贴板文件。")
        paths = []
        for index in range(count):
            length = query(handle, index, None, 0)
            if not 0 < length <= 32767:
                raise ApiError("无法读取剪贴板中的文件名。")
            buffer = ctypes.create_unicode_buffer(length + 1)
            if query(handle, index, buffer, length + 1) != length:
                raise ApiError("无法完整读取剪贴板中的文件名。")
            paths.append(Path(buffer.value))
        return paths
    finally:
        user.CloseClipboard()


def import_files(backend, paths, max_size, *, browser_preview=False):
    images, errors = [], []
    for path in paths:
        mime = IMAGE_TYPES.get(path.suffix.lower())
        if not mime:
            continue
        staged = None
        try:
            # Read one bounded snapshot; a file can change while the clipboard owns its name.
            if not path.is_absolute() or not path.is_file():
                raise ValueError("文件不存在或无法读取。")
            limit = 4 * 1024 * 1024 if mime == "image/svg+xml" else max_size
            if path.stat().st_size > limit:
                raise ValueError("文件超过 %d MiB。" % (limit // (1024 * 1024)))
            staged = backend.new_temp()
            remaining = limit
            with path.open("rb") as source, staged.open("wb") as target:
                while True:
                    chunk = source.read(min(256 * 1024, remaining + 1))
                    if not chunk:
                        break
                    if len(chunk) > remaining:
                        raise ValueError("读取时文件超过大小限制。")
                    target.write(chunk)
                    remaining -= len(chunk)
            asset = backend.add_vector(staged, **({"browser_preview": True} if browser_preview else {})) if mime == "image/svg+xml" else backend.add_asset(staged)
            images.append(dict(asset, name=path.name, type=mime))
        except (ValueError, ApiError) as error:
            errors.append("%s：%s" % (path.name, error))
        except OSError:
            errors.append("%s：无法读取图片文件。" % path.name)
        finally:
            if staged is not None:
                staged.unlink(missing_ok=True)
    return {"hasFiles": bool(paths), "images": images, "errors": errors}
