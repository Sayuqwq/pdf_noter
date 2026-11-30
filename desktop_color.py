"""Interactive, one-shot desktop pixel selection in the owned picker helper."""
import ctypes
from ctypes import wintypes
from native_ui_language import ui_text


def choose_palette(owner, initial):
    import re
    if not re.fullmatch(r'#[0-9a-fA-F]{6}',initial):
        raise ValueError('Invalid initial color')
    class ChooseColor(ctypes.Structure):
        _fields_ = [('size',wintypes.DWORD),('owner',wintypes.HWND),('instance',wintypes.HANDLE),
                    ('rgb',wintypes.DWORD),('custom',ctypes.POINTER(wintypes.DWORD)),
                    ('flags',wintypes.DWORD),('data',wintypes.LPARAM),('hook',ctypes.c_void_p),
                    ('template',wintypes.LPCWSTR)]
    colors=(wintypes.DWORD*16)(*([0xffffff]*16))
    r,g,b=bytes.fromhex(initial[1:])
    dialog=ChooseColor()
    dialog.size=ctypes.sizeof(dialog)
    dialog.owner=owner
    dialog.rgb=r | (g<<8) | (b<<16)
    dialog.custom=colors
    dialog.flags=3  # CC_RGBINIT | CC_FULLOPEN
    if not ctypes.windll.comdlg32.ChooseColorW(ctypes.byref(dialog)):
        return ''
    return '#%02x%02x%02x'%(dialog.rgb & 255,(dialog.rgb>>8) & 255,(dialog.rgb>>16) & 255)


def choose_color(owner):
    import tkinter as tk
    from PIL import Image, ImageGrab, ImageTk
    user = ctypes.windll.user32
    dpi = getattr(user, 'SetThreadDpiAwarenessContext', None)
    if dpi:
        dpi.restype = ctypes.c_void_p
    previous = dpi(ctypes.c_void_p(-4)) if dpi else None
    root = None
    try:
        left, top = (user.GetSystemMetrics(i) for i in (76, 77))
        desktop = ImageGrab.grab(all_screens=True).convert('RGB')
        root = tk.Tk()
        root.title(ui_text("页笺 · 屏幕取色"))
        root.withdraw()
        root.overrideredirect(True)
        root.attributes('-topmost', True)
        canvas = tk.Canvas(root, highlightthickness=0, borderwidth=0, cursor='crosshair')
        canvas.pack(fill='both', expand=True)
        backdrop = ImageTk.PhotoImage(desktop, master=root)
        canvas.create_image(0, 0, anchor='nw', image=backdrop)
        chosen = []
        def point(event):
            return (max(0, min(desktop.width-1, event.x_root-left)),
                    max(0, min(desktop.height-1, event.y_root-top)))
        def paint(event):
            x, y = point(event)
            zoom = desktop.crop((x-5, y-5, x+6, y+6)).resize((99,99),Image.Resampling.NEAREST)
            canvas.preview = ImageTk.PhotoImage(zoom, master=root)
            class MonitorInfo(ctypes.Structure):
                _fields_ = [('size',wintypes.DWORD),('monitor',wintypes.RECT),('work',wintypes.RECT),('flags',wintypes.DWORD)]
            user.MonitorFromPoint.argtypes = [wintypes.POINT,wintypes.DWORD]
            user.MonitorFromPoint.restype = wintypes.HANDLE
            info = MonitorInfo(); info.size = ctypes.sizeof(info)
            h = user.MonitorFromPoint(wintypes.POINT(event.x_root,event.y_root),2)
            user.GetMonitorInfoW(wintypes.HANDLE(h),ctypes.byref(info))
            px = x+22 if event.x_root+123<=info.monitor.right else x-123
            py = y-145 if event.y_root-145>=info.monitor.top else y+22
            canvas.delete('lens')
            canvas.create_rectangle(px-1,py-1,px+100,py+119,fill='#243036',tags='lens')
            canvas.create_image(px,py,anchor='nw',image=canvas.preview,tags='lens')
            canvas.create_rectangle(px+44,py+44,px+54,py+54,outline='white',tags='lens')
            canvas.create_rectangle(px+45,py+45,px+53,py+53,outline='black',tags='lens')
            canvas.create_text(px+49,py+109,text='#%02x%02x%02x'%desktop.getpixel((x,y)),fill='white',tags='lens')
        def accept(event):
            chosen.append('#%02x%02x%02x'%desktop.getpixel(point(event)))
            root.quit()
        canvas.bind('<Motion>',paint)
        canvas.bind('<Button-1>',accept)
        root.bind_all('<Escape>',lambda _:root.quit())
        root.protocol('WM_DELETE_WINDOW',root.quit)
        root.update_idletasks()
        root.deiconify()
        root.update_idletasks()
        user.GetParent.argtypes = [wintypes.HWND]
        user.GetParent.restype = wintypes.HWND
        hwnd = user.GetParent(root.winfo_id()) or root.winfo_id()
        # An owned popup stays with this reader and returns activation on dismissal.
        user.SetWindowLongPtrW.argtypes = [wintypes.HWND,ctypes.c_int,ctypes.c_ssize_t]
        user.SetWindowLongPtrW(wintypes.HWND(hwnd),-8,owner)
        user.SetWindowPos(wintypes.HWND(hwnd),wintypes.HWND(-1),left,top,desktop.width,desktop.height,0x40)
        canvas.focus_force()
        canvas.grab_set()
        root.update_idletasks()
        pointer = wintypes.POINT()
        if user.GetCursorPos(ctypes.byref(pointer)):
            from types import SimpleNamespace
            paint(SimpleNamespace(x_root=pointer.x,y_root=pointer.y))
        root.mainloop()
        return chosen[0] if chosen else ''
    finally:
        if root is not None:
            root.destroy()
        if previous:
            dpi(ctypes.c_void_p(previous))
