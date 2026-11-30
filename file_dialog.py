"""Run a native file dialog in a separate, windowless helper process."""
import json
import sys
import os
from native_ui_language import ui_text


def select_path(kind, name, owner_hwnd=None, launcher_pid=None, browser_pid=None, initial_dir=None, timing=None):
    if os.name == "nt":
        import native_windows
        if owner_hwnd and not native_windows.is_browser_owner(owner_hwnd, launcher_pid, browser_pid):
            raise ValueError("Invalid browser window owner")
        if kind in ("screen-color","choose-color"):
            if not owner_hwnd:
                raise ValueError("Desktop color selection requires the reader window")
            from desktop_color import choose_color, choose_palette
            return choose_palette(owner_hwnd,name) if kind == "choose-color" else choose_color(owner_hwnd)
        return native_windows.pick_file(kind, name, owner_hwnd or 0, initial_dir=initial_dir, timing=timing)
    import tkinter as tk
    from tkinter import filedialog
    root = tk.Tk()
    root.withdraw()
    try:
        if kind == "bookx-folder":
            path = filedialog.askdirectory(parent=root, title=ui_text("选择 BookxNote 笔记目录"), initialdir=initial_dir)
        elif kind in ("backup","ocr-pack"):
            title = "安装离线 OCR 组件" if kind == "ocr-pack" else "选择备份"
            path = filedialog.askopenfilename(parent=root, title=ui_text(title), filetypes=[(ui_text("ZIP 文件"), "*.zip")])
        elif kind in ("save-pdf", "save-copy"):
            path = filedialog.asksaveasfilename(parent=root, title=ui_text("另存 PDF 副本" if kind == "save-copy" else "选择恢复 PDF 的位置"), initialfile=name,
                                                 defaultextension=".pdf", filetypes=[(ui_text("PDF 文件"), "*.pdf")])
        else:
            path = filedialog.askopenfilename(parent=root, title=ui_text("选择原 PDF"), initialfile=name,
                                              filetypes=[(ui_text("PDF 文件"), "*.pdf")])
        return path
    finally:
        root.destroy()


def main(kind=None, name=None, result_file=None, owner_hwnd=None, launcher_pid=None, browser_pid=None):
    if kind is None:
        kind, name = sys.argv[1:3]
    path = select_path(kind, name, owner_hwnd, launcher_pid, browser_pid)
    if result_file is not None:
        with open(result_file, "w", encoding="utf-8") as output:
            json.dump(path, output, ensure_ascii=False)
    elif sys.stdout is not None:
        print(json.dumps(path, ensure_ascii=True))


if __name__ == "__main__":
    main()
