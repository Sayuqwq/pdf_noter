/* A thread-scoped installer and a subclass for one owned Chromium app window.
 * Build: gcc -shared -O2 -Wall -Wextra -o close_guard.dll close_guard.c -lcomctl32
 * The subclass deliberately stays loaded until the browser process exits.
 */
#define WIN32_LEAN_AND_MEAN
#define _WIN32_WINNT 0x0601
#include <windows.h>
#include <commctrl.h>

#define GUARD_ID ((UINT_PTR)0x50444e58)
#define GUARD_OK ((LRESULT)0x50444e47)
#define INSTALL_NAME L"PDFNoter.CloseGuard.Install.v1"
#define QUERY_NAME L"PDFNoter.CloseGuard.Query.v1"
#define GUARD_PROPERTY L"PDFNoter.CloseGuard.v1"

typedef struct Guard {
    HANDLE request;
    HHOOK keyboard;
    UINT query;
    UINT install;
    UINT remove;
    UINT keys[256];
} Guard;

/* The desktop shell owns these accelerators. Neutral keys carry commands
 * through Chromium's accelerator table to the focused reader renderer. */
#define SUPPRESS_KEY 256u
#define EXIT_KEY 257u
static UINT ReaderKey(UINT key, BOOL ctrl, BOOL shift, BOOL alt) {
    if (GetKeyState(VK_LWIN)<0 || GetKeyState(VK_RWIN)<0) return 0;
    if (alt && key==VK_F4 && !ctrl) return EXIT_KEY;
    if (!alt && !ctrl && key==VK_F3) return VK_F24; /* next/previous reader search result */
    if (!alt && !ctrl && key==VK_F24) return SUPPRESS_KEY;
    if (!alt && ctrl) {
        if (key>='1' && key<='9' && !shift) return VK_F13+key-'1';
        if ((key=='W' || key==VK_F4) && !shift) return VK_F22;
        if (key=='D' && !shift) return VK_F8;  /* duplicate selected controls */
        if (key=='H' && !shift) return VK_F7;  /* find and replace in annotations */
        if (key==VK_F8 && !shift) return SUPPRESS_KEY;
        if (key=='P' && !shift) return VK_F9;  /* print original PDF */
        if (key==VK_F9 && !shift) return SUPPRESS_KEY;
        if (key=='O' && !shift) return VK_F23;
        if (key==VK_TAB) return VK_F24;
        if (key=='S' && shift) return VK_F22;
        if (key=='N' || key=='T' || key=='W' || key=='L' || key=='P' || key=='R' ||
            key=='J' || key=='H' || key=='D' || key=='U' || key=='E' || key=='K' ||
            (shift && (key=='I' || key=='C' || key==VK_DELETE))) return SUPPRESS_KEY;
    }
    if ((ctrl && shift && !alt && (key=='B' || key=='M' || key=='A' || key=='Q')) ||
        (shift && key==VK_ESCAPE && !ctrl && !alt) || key==VK_F1 || key==VK_F3 ||
        key==VK_F5 || key==VK_F6 || key==VK_F7 || (key==VK_F10 && !shift) || key==VK_F12 ||
        (alt && !ctrl && (key==VK_LEFT || key==VK_RIGHT || key==VK_HOME || key=='D' || key=='E' || key=='F'))) return SUPPRESS_KEY;
    return 0;
}

static LRESULT CALLBACK CloseKeys(int code, WPARAM wp, LPARAM lp) {
    if (code >= 0 && wp == PM_REMOVE) {
        MSG *message = (MSG *)lp;
        Guard *guard = (Guard *)GetPropW(GetAncestor(message->hwnd,GA_ROOT),GUARD_PROPERTY);
        UINT key = (UINT)message->wParam;
        BOOL down = message->message==WM_KEYDOWN || message->message==WM_SYSKEYDOWN;
        BOOL up = message->message==WM_KEYUP || message->message==WM_SYSKEYUP;
        if (guard && key<256 && (down || up)) {
            UINT command=guard->keys[key];
            if (down && !(message->lParam & (1L<<30))) {
                command=ReaderKey(key,GetKeyState(VK_CONTROL)<0,GetKeyState(VK_SHIFT)<0,
                                  (message->lParam & (1L<<29))!=0);
                guard->keys[key]=command;
                if (command==EXIT_KEY) SetEvent(guard->request);
            }
            if (up) guard->keys[key]=0;
            if (command>=SUPPRESS_KEY) message->message=WM_NULL;
            else if (command) message->wParam=command;
        }
    }
    return CallNextHookEx(NULL, code, wp, lp);
}

static BOOL CloseButton(HWND hwnd, UINT message, WPARAM wp, LPARAM lp) {
    if (message == WM_NCLBUTTONDOWN || message == WM_NCLBUTTONUP || message == WM_NCLBUTTONDBLCLK)
        return wp == HTCLOSE;
    if (message == WM_LBUTTONDOWN || message == WM_LBUTTONUP || message == WM_LBUTTONDBLCLK) {
        POINT point = {(SHORT)LOWORD(lp), (SHORT)HIWORD(lp)};
        ClientToScreen(hwnd, &point);
        return DefSubclassProc(hwnd, WM_NCHITTEST, 0, MAKELPARAM(point.x, point.y)) == HTCLOSE;
    }
    return FALSE;
}

static LRESULT CALLBACK GuardProc(HWND hwnd, UINT message, WPARAM wp, LPARAM lp,
                                 UINT_PTR id, DWORD_PTR data) {
    Guard *guard = (Guard *)data;
    (void)id;
    if (message == WM_CLOSE ||
        (message == WM_SYSCOMMAND && (wp & 0xfff0) == SC_CLOSE)) {
        SetEvent(guard->request);
        return 0;
    }
    if (CloseButton(hwnd, message, wp, lp)) {
        if (message == WM_NCLBUTTONUP || message == WM_LBUTTONUP) SetEvent(guard->request);
        return 0;
    }
    if (message == guard->query) {
        return (HANDLE)wp == guard->request ? GUARD_OK : 0;
    }
    if (message == guard->install) {
        return (HANDLE)wp == guard->request ? GUARD_OK : 0;
    }
    if (message == WM_NCDESTROY || (message == guard->remove && (HANDLE)wp == guard->request)) {
        BOOL remove_only = message == guard->remove;
        RemoveWindowSubclass(hwnd, GuardProc, GUARD_ID);
        RemovePropW(hwnd, GUARD_PROPERTY);
        UnhookWindowsHookEx(guard->keyboard);
        CloseHandle(guard->request);
        HeapFree(GetProcessHeap(), 0, guard);
        if (remove_only) return GUARD_OK;
    }
    return DefSubclassProc(hwnd, message, wp, lp);
}

__declspec(dllexport) LRESULT CALLBACK CloseGuardHook(int code, WPARAM wp, LPARAM lp) {
    if (code >= 0) {
        CWPSTRUCT *message = (CWPSTRUCT *)lp;
        if (message->message == RegisterWindowMessageW(INSTALL_NAME)) {
            DWORD owner = 0;
            WCHAR class_name[64];
            GetWindowThreadProcessId(message->hwnd, &owner);
            GetClassNameW(message->hwnd, class_name, 64);
            if (owner == GetCurrentProcessId() &&
                lstrcmpW(class_name, L"Chrome_WidgetWin_1") == 0 &&
                GetAncestor(message->hwnd, GA_ROOT) == message->hwnd &&
                !GetPropW(message->hwnd, GUARD_PROPERTY)) {
                HMODULE pinned;
                Guard *guard = (Guard *)HeapAlloc(GetProcessHeap(), HEAP_ZERO_MEMORY, sizeof(Guard));
                if (guard) {
                    guard->request = (HANDLE)message->wParam;
                    guard->query = RegisterWindowMessageW(QUERY_NAME);
                    guard->install = message->message;
                    guard->remove = RegisterWindowMessageW(L"PDFNoter.CloseGuard.Remove.v1");
                    if (!GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS |
                                           GET_MODULE_HANDLE_EX_FLAG_PIN,
                                           (LPCWSTR)(ULONG_PTR)&GuardProc, &pinned) ||
                        !SetWindowSubclass(message->hwnd, GuardProc, GUARD_ID, (DWORD_PTR)guard)) {
                        HeapFree(GetProcessHeap(), 0, guard);
                    } else if (!SetPropW(message->hwnd, GUARD_PROPERTY, (HANDLE)guard)) {
                        RemoveWindowSubclass(message->hwnd, GuardProc, GUARD_ID);
                        HeapFree(GetProcessHeap(), 0, guard);
                    } else {
                        guard->keyboard = SetWindowsHookExW(WH_GETMESSAGE, CloseKeys, pinned, GetCurrentThreadId());
                        if (!guard->keyboard) {
                            RemoveWindowSubclass(message->hwnd, GuardProc, GUARD_ID);
                            RemovePropW(message->hwnd, GUARD_PROPERTY);
                            HeapFree(GetProcessHeap(), 0, guard);
                        }
                    }
                }
            }
        }
    }
    return CallNextHookEx(NULL, code, wp, lp);
}

BOOL WINAPI DllMain(HINSTANCE module, DWORD reason, LPVOID reserved) {
    (void)module; (void)reason; (void)reserved;
    return TRUE;
}
