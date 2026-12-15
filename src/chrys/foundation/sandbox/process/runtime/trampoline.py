# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Exec trampoline: place inherited fds, take a terminal, then exec a command.

The broker starts it as ``python -I -S trampoline.py <metadata-json> <argv...>`` already
confined: this file and the interpreter can be overwritten by the main process,
so nothing here may run with more rights than the command will have. The spec
holds the program to exec and an fd map (``[[received_fd, target_fd], ...]``) that
puts the caller's extra fds back on the numbers the caller expects. Stdio (0-2)
is already in place.
"""

import errno
import json
import os
import sys
from typing import Any, cast

if sys.platform != "win32":
    import fcntl

_EXEC_FAILED = 127


def _place_fds(fd_map: list[list[int]]) -> None:
    if not fd_map:
        return
    # No temporary may overlap any destination, including a high pass_fds fd.
    base = max(3, *(target + 1 for _, target in fd_map))
    staged = []
    posix_fcntl = cast(Any, fcntl)
    try:
        for source, target in fd_map:
            staged.append((posix_fcntl.fcntl(source, posix_fcntl.F_DUPFD_CLOEXEC, base), target))
            os.close(source)
        for temp, target in staged:
            os.dup2(temp, target, inheritable=True)
    finally:
        for temp, _ in staged:
            os.close(temp)


def main() -> int:
    spec = json.loads(sys.argv[1])
    argv = sys.argv[2:]
    program = str(spec.get("program") or argv[0])
    error_fd = spec.get("exec_error_fd")
    try:
        _place_fds(spec.get("fd_map", []))
        if error_fd is not None:
            os.set_inheritable(error_fd, False)
        if spec.get("ctty"):
            # A terminal program: this process leads its own session (the broker
            # started it so), and takes the terminal on its stdin as that
            # session's controlling terminal, as it would outside the sandbox.
            import termios

            cast(Any, fcntl).ioctl(0, cast(Any, termios).TIOCSCTTY, 0)
    except OSError as exc:
        os.write(2, f"sandbox: could not start command: {exc}\n".encode(errors="replace"))
        return _EXEC_FAILED
    os.environ["CHRYS_FILE_SANDBOX_INHERITED"] = "1"
    try:
        if "/" in program:
            os.execve(program, argv, os.environ)
        os.execvpe(program, argv, os.environ)
    except OSError as exc:
        if error_fd is not None:
            os.write(error_fd, bytes([exc.errno if exc.errno and 0 < exc.errno < 256 else errno.EIO]))
            return _EXEC_FAILED
        os.write(2, f"sandbox: {program}: {exc.strerror or exc}\n".encode(errors="replace"))
    return _EXEC_FAILED


if __name__ == "__main__":
    raise SystemExit(main())
