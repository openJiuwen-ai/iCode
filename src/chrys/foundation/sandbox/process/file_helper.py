# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""One client connection to a confined file helper."""

from __future__ import annotations

import contextlib
import errno as errno_mod
import os
import socket
import threading
from typing import Any

from chrys.foundation.sandbox.process.runtime import confine

_FD_LESS_OPS = frozenset({"mkdir", "unlink", "rmdir", "rename", "symlink"})


class HelperGone(ConnectionError):
    """The helper was retired or died; the caller should retry with the current one."""


class FileHelper:
    """One confined file helper and the read set it was started with."""

    def __init__(
        self, sock: socket.socket, paths: frozenset[str], version: int, writes: frozenset[str] = frozenset()
    ) -> None:
        self.sock = sock
        self.paths = paths
        self.writes = writes
        self.version = version
        self.lock = threading.Lock()
        self.ready = False
        self.closed = False
        self.pid = 0

    def _await_ready(self) -> None:
        if self.ready:
            return
        message, fds = confine.recv(self.sock)
        for fd in fds:
            os.close(fd)
        if not message or not message.get("ready"):
            raise HelperGone((message or {}).get("error", "file helper failed to start"))
        self.ready = True
        self.pid = int(message.get("pid", 0))

    def request(self, message: dict[str, Any]) -> int:
        with self.lock:
            if self.closed:
                raise HelperGone("retired")
            try:
                self._await_ready()
                confine.send(self.sock, message)
                reply, fds = confine.recv(self.sock)
                if reply is None:
                    raise HelperGone("file helper exited")
            except OSError as exc:
                self._close_locked()
                if isinstance(exc, HelperGone):
                    raise
                raise HelperGone(str(exc)) from exc
            if reply.get("ok") and not fds and message.get("op") in _FD_LESS_OPS:
                return -1
            if not reply.get("ok") or not fds:
                for fd in fds:
                    os.close(fd)
                code = int(reply.get("errno") or errno_mod.EACCES)
                raise OSError(code, reply.get("error") or os.strerror(code), message.get("path"))
            for extra in fds[1:]:
                os.close(extra)
            return fds[0]

    def _close_locked(self) -> None:
        if not self.closed:
            self.closed = True
            with contextlib.suppress(OSError):
                self.sock.close()

    def retire(self) -> None:
        with self.lock:
            self._close_locked()
