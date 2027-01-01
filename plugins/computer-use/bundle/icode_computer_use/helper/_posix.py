# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""POSIX process-group liveness, kill, Linux PR_SET_PDEATHSIG, and macOS watchdog helpers."""

from __future__ import annotations

import contextlib
import ctypes
import os
import subprocess
import sys
from pathlib import Path
from typing import Any, Final, cast

_PR_SET_PDEATHSIG: Final = 1
_SIGKILL: Final = 9

_LINUX_PRCTL: Any | None = None
_LINUX_PRCTL_PROBED = False


def linux_proc_group_has_live_member(pgid: int, proc_root: Path = Path("/proc")) -> bool | None:
    try:
        entries = list(proc_root.iterdir())
    except OSError:
        return None
    for entry in entries:
        if not entry.name.isdigit():
            continue
        try:
            raw = (entry / "stat").read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        rparen = raw.rfind(")")
        if rparen < 0:
            continue
        fields = raw[rparen + 1 :].split()
        if len(fields) < 3:
            continue
        state = fields[0]
        try:
            member_pgid = int(fields[2])
        except ValueError:
            continue
        if member_pgid == pgid and state not in {"Z", "X", "x"}:
            return True
    return False


def posix_group_alive(pid: int) -> bool:
    if sys.platform == "win32" or pid <= 0:
        return False
    killpg = getattr(os, "killpg", None)
    if killpg is None:
        return False
    try:
        killpg(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False
    if sys.platform.startswith("linux"):
        live = linux_proc_group_has_live_member(pid)
        if live is not None:
            return live
    return True


def posix_kill_group(pid: int) -> None:
    posix_os = cast(Any, os)
    pgid = pid
    with contextlib.suppress(OSError):
        pgid = int(posix_os.getpgid(pid))
    with contextlib.suppress(OSError):
        posix_os.killpg(pgid, _SIGKILL)
    with contextlib.suppress(OSError):
        os.kill(pid, _SIGKILL)


def get_linux_prctl() -> Any | None:
    global _LINUX_PRCTL, _LINUX_PRCTL_PROBED
    if _LINUX_PRCTL_PROBED:
        return _LINUX_PRCTL
    _LINUX_PRCTL_PROBED = True
    if not sys.platform.startswith("linux"):
        return None
    try:
        _LINUX_PRCTL = ctypes.CDLL(None, use_errno=True).prctl
    except OSError:
        _LINUX_PRCTL = None
    return _LINUX_PRCTL


def preexec_pdeathsig(parent_pid: int) -> None:  # pragma: no cover
    if not sys.platform.startswith("linux"):
        return
    prctl = _LINUX_PRCTL
    if prctl is None:
        return
    try:
        prctl(_PR_SET_PDEATHSIG, _SIGKILL, 0, 0, 0)
    except OSError:
        return
    if os.getppid() != parent_pid:
        os._exit(1)


def start_macos_watchdog(child_pid: int) -> tuple[int, subprocess.Popen[Any]] | None:  # pragma: no cover
    if sys.platform != "darwin":
        return None
    read_fd: int | None = None
    write_fd: int | None = None
    try:
        read_fd, write_fd = os.pipe()
        script = (
            "import os, signal, sys\n"
            "data = b''\n"
            "try:\n    data = os.read(int(sys.argv[1]), 1)\n"
            "except OSError:\n    pass\n"
            "if data == b'0':\n    sys.exit(0)\n"
            "try:\n    os.killpg(int(sys.argv[2]), signal.SIGKILL)\n"
            "except OSError:\n    pass\n"
        )
        proc = subprocess.Popen(
            [sys.executable, "-c", script, str(read_fd), str(int(child_pid))],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            pass_fds=(read_fd,),
            start_new_session=True,
        )
        os.close(read_fd)
        read_fd = None
        return write_fd, proc
    except OSError:
        if read_fd is not None:
            with contextlib.suppress(OSError):
                os.close(read_fd)
        if write_fd is not None:
            with contextlib.suppress(OSError):
                os.close(write_fd)
        return None
