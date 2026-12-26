# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Real local desktop GUI Oracle testbed for ``icode-computer-use`` Tier-1 verification.

On Windows, creates a genuine native Win32 window with native child controls (``EDIT``, ``BUTTON``,
``BS_AUTOCHECKBOX``, ``STATIC``) so Windows UI Automation (UIA) exposes real ``InvokePattern``,
``ValuePattern``, and ``TogglePattern`` controls alongside coordinate/HID interactions. Writes an
independent ground-truth JSON Oracle file on every OS UI event.
"""

from __future__ import annotations

import argparse
import ctypes
import hashlib
import json
import os
import sys
import time
from pathlib import Path
from typing import Any, Literal

_WM_FOCUS_CONTROL = 0x8001  # WM_APP + 1
_FOCUS_CONTROLS = ("edit", "check")


def focus_control(hwnd: int, control: Literal["edit", "check"]) -> int:
    """Ask the testbed UI thread to move focus without generating keyboard or mouse input."""
    from ctypes import wintypes

    send = ctypes.WinDLL("user32", use_last_error=True).SendMessageTimeoutW
    send.argtypes = [
        wintypes.HWND,
        wintypes.UINT,
        wintypes.WPARAM,
        wintypes.LPARAM,
        wintypes.UINT,
        wintypes.UINT,
        ctypes.POINTER(ctypes.c_size_t),
    ]
    send.restype = ctypes.c_ssize_t
    focused = ctypes.c_size_t()
    index = _FOCUS_CONTROLS.index(control)
    if not send(hwnd, _WM_FOCUS_CONTROL, index, 0, 0, 1000, ctypes.byref(focused)) or not focused.value:
        raise RuntimeError(f"Testbed could not confirm foreground focus on {control}.")
    return focused.value


def _atomic_write_json(path: Path, payload: dict[str, Any]) -> None:
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    # A concurrent oracle read briefly prevents replacement on Windows.
    # Never publish a partial JSON document or swallow a persistent failure.
    for attempt in range(10):
        try:
            os.replace(tmp, path)
            return
        except PermissionError:
            if attempt == 9:
                raise
            time.sleep(0.01)


def _run_win32_testbed(state_file: Path, *, title: str, timeout_s: float, scenario: str) -> int:
    from ctypes import wintypes

    user32 = ctypes.WinDLL("user32", use_last_error=True)
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)

    LRESULT = ctypes.c_ssize_t
    WNDPROC = ctypes.WINFUNCTYPE(LRESULT, wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM)

    class WNDCLASSW(ctypes.Structure):
        _fields_ = [
            ("style", wintypes.UINT),
            ("lpfnWndProc", WNDPROC),
            ("cbClsExtra", ctypes.c_int),
            ("cbWndExtra", ctypes.c_int),
            ("hInstance", wintypes.HINSTANCE),
            ("hIcon", wintypes.HICON),
            ("hCursor", wintypes.HANDLE),
            ("hbrBackground", wintypes.HBRUSH),
            ("lpszMenuName", wintypes.LPCWSTR),
            ("lpszClassName", wintypes.LPCWSTR),
        ]

    def api(name: str, result: Any, *args: Any) -> None:
        func = getattr(user32, name)
        func.argtypes = list(args)
        func.restype = result

    window = wintypes.HWND
    message = (window, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM)
    rect_args = (ctypes.c_int,) * 4
    text = wintypes.LPCWSTR
    flag = wintypes.BOOL
    msg_ptr = ctypes.POINTER(wintypes.MSG)
    api("DefWindowProcW", LRESULT, *message)
    api("SendMessageW", LRESULT, *message)
    api("RegisterClassW", wintypes.ATOM, ctypes.POINTER(WNDCLASSW))
    api(
        "CreateWindowExW",
        window,
        wintypes.DWORD,
        text,
        text,
        wintypes.DWORD,
        *rect_args,
        window,
        wintypes.HMENU,
        wintypes.HINSTANCE,
        wintypes.LPVOID,
    )
    api("GetWindowTextW", ctypes.c_int, window, wintypes.LPWSTR, ctypes.c_int)
    api("SetWindowTextW", flag, window, text)
    api("GetWindowRect", flag, window, ctypes.POINTER(wintypes.RECT))
    api("MoveWindow", flag, window, *rect_args, flag)
    api("SetFocus", window, window)
    api("GetFocus", window)
    api("GetForegroundWindow", window)
    api("SetTimer", ctypes.c_size_t, window, ctypes.c_size_t, wintypes.UINT, wintypes.LPVOID)
    api("KillTimer", flag, window, ctypes.c_size_t)
    api("ShowWindow", flag, window, ctypes.c_int)
    api("EnableWindow", flag, window, flag)
    api("UpdateWindow", flag, window)
    api("DestroyWindow", flag, window)
    api("PostQuitMessage", None, ctypes.c_int)
    api("GetMessageW", ctypes.c_int, msg_ptr, window, wintypes.UINT, wintypes.UINT)
    api("TranslateMessage", flag, msg_ptr)
    api("DispatchMessageW", LRESULT, msg_ptr)
    kernel32.GetModuleHandleW.argtypes = [text]
    kernel32.GetModuleHandleW.restype = wintypes.HMODULE

    WS_OVERLAPPEDWINDOW = 0x00CF0000
    WS_POPUP = 0x80000000
    WS_VISIBLE = 0x10000000
    WS_CHILD = 0x40000000
    WS_BORDER = 0x00800000
    WS_TABSTOP = 0x00010000
    ES_AUTOHSCROLL = 0x0080
    BS_PUSHBUTTON = 0x0000
    BS_AUTOCHECKBOX = 0x0003
    WM_COMMAND = 0x0111
    WM_DESTROY = 0x0002
    WM_TIMER = 0x0113
    WM_MOUSEWHEEL = 0x020A
    BM_GETCHECK = 0x00F0
    BST_CHECKED = 0x0001
    COLOR_WINDOW = 5

    ID_EDIT = 101
    ID_CHECK = 102
    ID_INC = 103
    ID_SUBMIT = 104
    ID_STATUS = 105
    TIMER_TIMEOUT = 1

    state: dict[str, Any] = {
        "pid": os.getpid(),
        "title": title,
        "ready": False,
        "window_bounds": None,
        "clicks": 0,
        "scroll_events": 0,
        "checkbox": False,
        "toggles": 0,
        "changes": 0,
        "scenario": scenario,
        "submissions": [],
    }
    handles: dict[str, int] = {}

    def persist(hwnd: int) -> None:
        rect = wintypes.RECT()
        if user32.GetWindowRect(hwnd, ctypes.byref(rect)):
            state["window_bounds"] = {
                "x": rect.left,
                "y": rect.top,
                "width": rect.right - rect.left,
                "height": rect.bottom - rect.top,
            }
        _atomic_write_json(state_file, state)

    def read_edit() -> str:
        buf = ctypes.create_unicode_buffer(1024)
        user32.GetWindowTextW(handles["edit"], buf, 1024)
        return buf.value

    def create_edit(hwnd: int) -> int:
        return user32.CreateWindowExW(
            0,
            "EDIT",
            "",
            WS_CHILD | WS_VISIBLE | WS_BORDER | WS_TABSTOP | ES_AUTOHSCROLL,
            20,
            54,
            360,
            28,
            hwnd,
            ID_EDIT,
            hinst,
            None,
        )

    def inject_transition(hwnd: int) -> None:
        if scenario == "replace":
            user32.DestroyWindow(handles["edit"])
            handles["edit"] = create_edit(hwnd)
            state["replaced"] = True
        elif scenario in {"passive", "modal"}:
            passive = scenario == "passive"
            if not passive:
                user32.EnableWindow(hwnd, False)
            # WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW and disjoint bounds for the passive case.
            handles["extra"] = user32.CreateWindowExW(
                0x08000080 if passive else 0,
                "STATIC",
                "",
                WS_POPUP | WS_BORDER,
                5 if passive else 220,
                5 if passive else 260,
                64,
                40,
                hwnd,
                None,
                hinst,
                None,
            )
            # SW_SHOWNOACTIVATE matters even with WS_EX_NOACTIVATE during creation.
            user32.ShowWindow(handles["extra"], 4 if passive else 5)
            state["extra_window"] = bool(handles["extra"])

    def reveal_field(hwnd: int) -> None:
        if not handles.get("edit"):
            handles["edit"] = create_edit(hwnd)
            if scenario == "ambiguous":
                handles["other"] = create_edit(hwnd)
        user32.SetWindowTextW(handles["status"], f"Counter={state['clicks']}")
        persist(hwnd)

    def wnd_proc(hwnd: int, msg: int, wparam: int, lparam: int) -> int:
        if msg == _WM_FOCUS_CONTROL:
            if wparam >= len(_FOCUS_CONTROLS) or user32.GetForegroundWindow() != hwnd:
                return 0
            child = handles.get(_FOCUS_CONTROLS[wparam])
            if not child:
                return 0
            user32.SetFocus(child)
            return child if user32.GetFocus() == child and user32.GetForegroundWindow() == hwnd else 0
        if msg == WM_COMMAND:
            ctrl_id = wparam & 0xFFFF
            # Controls can also notify about focus and redraw. Count BN_CLICKED only.
            if ctrl_id in {ID_INC, ID_CHECK, ID_SUBMIT} and wparam >> 16:
                return 0
            if ctrl_id == ID_INC:
                state["clicks"] += 1
                if state["clicks"] == 1:
                    inject_transition(hwnd)
                if scenario in {"dynamic", "ambiguous"}:
                    user32.SetWindowTextW(handles["status"], "Not Counter=1")
                    user32.SetTimer(hwnd, 42, 350, None)
                else:
                    reveal_field(hwnd)
                return 0
            if ctrl_id == ID_EDIT and (wparam >> 16) == 0x0300:
                state["changes"] += 1
                persist(hwnd)
                return 0
            if ctrl_id == ID_CHECK:
                state["toggles"] += 1
                checked = user32.SendMessageW(handles["check"], BM_GETCHECK, 0, 0) == BST_CHECKED
                state["checkbox"] = bool(checked)
                user32.SetWindowTextW(handles["status"], f"Confirmed={state['checkbox']}")
                persist(hwnd)
                return 0
            if ctrl_id == ID_SUBMIT:
                if not handles.get("edit"):
                    return 0
                val = read_edit()
                digest = hashlib.sha256(val.encode("utf-8")).hexdigest()[:12]
                receipt = f"RCPT-{digest}"
                state["submissions"].append(
                    {
                        "text": val,
                        "clicks": state["clicks"],
                        "checkbox": state["checkbox"],
                        "receipt": receipt,
                        "ts": time.time(),
                    }
                )
                if scenario in {"dynamic", "ambiguous"}:
                    user32.DestroyWindow(handles.pop("edit"))
                user32.SetWindowTextW(handles["status"], f"Submitted {receipt}")
                persist(hwnd)
                return 0
        elif msg == WM_MOUSEWHEEL:
            state["scroll_events"] += 1
            persist(hwnd)
            return 0
        elif msg == WM_TIMER and wparam == 42:
            user32.KillTimer(hwnd, 42)
            reveal_field(hwnd)
            return 0
        elif msg == WM_TIMER and wparam == TIMER_TIMEOUT:
            user32.DestroyWindow(hwnd)
            return 0
        elif msg == WM_DESTROY:
            if zero_hwnd := handles.get("zero_helper"):
                user32.DestroyWindow(zero_hwnd)
            user32.PostQuitMessage(0)
            return 0
        return int(user32.DefWindowProcW(hwnd, msg, wparam, lparam))

    proc_ref = WNDPROC(wnd_proc)
    hinst = kernel32.GetModuleHandleW(None)
    cls_name = f"ICodeCuaTestbedClass_{os.getpid()}"
    wc = WNDCLASSW()
    wc.lpfnWndProc = proc_ref
    wc.hInstance = hinst
    wc.hbrBackground = wintypes.HBRUSH(COLOR_WINDOW + 1)
    wc.lpszClassName = cls_name
    if not user32.RegisterClassW(ctypes.byref(wc)):
        raise ctypes.WinError(ctypes.get_last_error())

    hwnd = user32.CreateWindowExW(
        0,
        cls_name,
        title,
        WS_OVERLAPPEDWINDOW | WS_VISIBLE,
        120,
        120,
        520,
        320,
        None,
        None,
        hinst,
        None,
    )
    if not hwnd:
        raise ctypes.WinError(ctypes.get_last_error())
    handles["main"] = hwnd
    state["hwnd"] = hwnd
    # Also spawn a visible 0x0 top-level helper window (mirrors Windows IME/CEF/tray helper windows)
    # so Tier 1 multi-step batches continuously verify 0x0 windows never trip incomplete-enum fail-closed.
    handles["zero_helper"] = user32.CreateWindowExW(
        0, "STATIC", "", WS_POPUP | WS_VISIBLE, 0, 0, 0, 0, None, None, hinst, None
    )
    handles["status"] = user32.CreateWindowExW(
        0, "STATIC", "Ready for automation", WS_CHILD | WS_VISIBLE, 20, 18, 440, 24, hwnd, ID_STATUS, hinst, None
    )
    if scenario == "nested":
        user32.CreateWindowExW(
            0, "STATIC", "Submitted 123", WS_CHILD | WS_VISIBLE, 180, 0, 150, 20, handles["status"], 110, hinst, None
        )
    if scenario in {"wide", "siblings"}:
        for n in range(160 if scenario == "wide" else 256):
            user32.CreateWindowExW(
                0,
                "STATIC",
                f"Row {n}",
                WS_CHILD | WS_VISIBLE,
                395 + (n % 2) * 38,
                50 + n % 12 * 10,
                35,
                10,
                hwnd,
                500 + n,
                hinst,
                None,
            )
    if scenario not in {"dynamic", "ambiguous"}:
        handles["edit"] = create_edit(hwnd)
    handles["check"] = user32.CreateWindowExW(
        0,
        "BUTTON",
        "Confirm Batch",
        WS_CHILD | WS_VISIBLE | WS_TABSTOP | BS_AUTOCHECKBOX,
        20,
        96,
        180,
        28,
        hwnd,
        ID_CHECK,
        hinst,
        None,
    )
    handles["inc"] = user32.CreateWindowExW(
        0,
        "BUTTON",
        "Increment Counter",
        WS_CHILD | WS_VISIBLE | WS_TABSTOP | BS_PUSHBUTTON,
        20,
        140,
        160,
        34,
        hwnd,
        ID_INC,
        hinst,
        None,
    )
    handles["submit"] = user32.CreateWindowExW(
        0,
        "BUTTON",
        "Submit Order",
        WS_CHILD | WS_VISIBLE | WS_TABSTOP | BS_PUSHBUTTON,
        200,
        140,
        150,
        34,
        hwnd,
        ID_SUBMIT,
        hinst,
        None,
    )

    if scenario in {"natural", "dynamic"}:
        user32.SetWindowTextW(handles["status"], "Counter=0")
        if scenario in {"dynamic", "ambiguous"}:
            user32.CreateWindowExW(
                0,
                "STATIC",
                "Order text field appears after increment",
                WS_CHILD | WS_VISIBLE,
                20,
                185,
                430,
                20,
                hwnd,
                199,
                hinst,
                None,
            )
    if scenario in {"orders", "natural", "dynamic"}:
        if not user32.MoveWindow(hwnd, 120, 60, 610, 590, True):
            raise ctypes.WinError(ctypes.get_last_error())
        for index in range(20):
            row, column = divmod(index, 2)
            label = f"Warehouse {index + 1:02d} - ready"
            bounds = (20 + 260 * column, 205 + 30 * row, 235, 25)
            child = user32.CreateWindowExW(
                0, "STATIC", label, WS_CHILD | WS_VISIBLE, *bounds, hwnd, 200 + index, hinst, None
            )
            if not child:
                raise ctypes.WinError(ctypes.get_last_error())
    user32.ShowWindow(hwnd, 5)
    user32.UpdateWindow(hwnd)
    if timeout_s > 0:
        user32.SetTimer(hwnd, TIMER_TIMEOUT, int(timeout_s * 1000), None)
    state["ready"] = True
    persist(hwnd)

    event = wintypes.MSG()
    pointer = ctypes.byref(event)
    while True:
        status = user32.GetMessageW(pointer, None, 0, 0)
        if status == -1:
            raise ctypes.WinError(ctypes.get_last_error())
        if not status:
            return int(event.wParam)
        user32.TranslateMessage(pointer)
        user32.DispatchMessageW(pointer)


def run_testbed(state_file: Path, *, title: str, timeout_s: float = 60.0, scenario: str = "normal") -> int:
    if sys.platform == "win32":
        return _run_win32_testbed(state_file, title=title, timeout_s=timeout_s, scenario=scenario)
    raise RuntimeError("Non-Windows Tier-1 desktop testbed is not implemented yet.")


def main() -> int:
    parser = argparse.ArgumentParser(description="Run local desktop GUI Oracle testbed.")
    parser.add_argument("--state-file", required=True, type=Path)
    parser.add_argument("--title", default="iCode CUA Testbed")
    parser.add_argument(
        "--scenario",
        choices=[
            "normal",
            "modal",
            "passive",
            "replace",
            "orders",
            "natural",
            "dynamic",
            "ambiguous",
            "nested",
            "wide",
            "siblings",
        ],
        default="normal",
    )
    parser.add_argument("--timeout", type=float, default=60.0)
    args = parser.parse_args()
    return run_testbed(args.state_file, title=args.title, timeout_s=args.timeout, scenario=args.scenario)


if __name__ == "__main__":
    sys.exit(main())
