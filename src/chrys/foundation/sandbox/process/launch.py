# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Per-launch command paths, terminal ownership and exec status."""

from __future__ import annotations

import asyncio
import contextlib
import contextvars
import os
import socket
from collections.abc import Awaitable, Callable, Generator, Mapping

from chrys.foundation.sandbox.process.runtime import confine

wants_controlling_tty: contextvars.ContextVar[bool] = contextvars.ContextVar("sandbox_ctty", default=False)
"""Set while iCode starts a program on a terminal it should control (the TUI's own terminal)."""

launch_error_socket: contextvars.ContextVar[socket.socket | None] = contextvars.ContextVar(
    "sandbox_launch_error_socket", default=None
)
launch_workspace: contextvars.ContextVar[tuple[str, ...]] = contextvars.ContextVar(
    "sandbox_launch_workspace", default=()
)
launch_writes: contextvars.ContextVar[tuple[str, ...]] = contextvars.ContextVar("sandbox_launch_writes", default=())
"""Paths the program started in this context, and no other, may also change."""
launch_reads: contextvars.ContextVar[tuple[str, ...]] = contextvars.ContextVar("sandbox_launch_reads", default=())
"""Extra paths a program *the person configured* (an ACP agent, an MCP server)
may read when iCode starts it: its own files. Never set for model-chosen commands."""


def find_program(command: str, cwd: str, env: Mapping[str, str] | None) -> str | None:
    """Resolve bare commands using the child's PATH, including relative and empty entries."""
    import shutil

    search = os.pathsep.join(p if os.path.isabs(p) else os.path.join(cwd, p) for p in os.get_exec_path(env))
    return shutil.which(command, path=search)


def configured_program_paths(
    command: str,
    args: tuple[str, ...] | list[str] = (),
    cwd: str | None = None,
    *,
    env: Mapping[str, str] | None = None,
) -> list[str]:
    """The program's own folder, the files its arguments name and its chosen working directory."""

    found: list[str] = []

    def add_path(path: str, *, program: bool = False) -> None:
        # "." may still exist after the launch directory has been unlinked.
        # Ignore unnamed paths without losing the other absolute arguments.
        try:
            target = confine.real(path)
        except FileNotFoundError:
            return
        found.append(os.path.dirname(target) if program or not os.path.isdir(target) else target)

    if cwd and os.path.isdir(cwd):
        add_path(cwd)
    # Resolve relative names only when needed. An absolute command works
    # even when the launch directory no longer has a name.
    base = cwd if cwd is not None else "."
    if os.sep in command:
        resolved = command if os.path.isabs(command) else os.path.join(base, command)
    else:
        resolved = find_program(command, base, env)
    if resolved:
        add_path(resolved, program=True)
    for arg in args:
        candidate = arg if os.path.isabs(arg) or cwd is None else os.path.join(cwd, arg)
        if os.path.exists(candidate):
            add_path(candidate)
    return found


@contextlib.contextmanager
def controlling_terminal() -> Generator[None]:
    """The program started in this block takes its stdin terminal as controlling terminal.

    Outside the sandbox the caller's ``preexec_fn`` does that in the child;
    under it the child iCode holds is a stub, so the real program — a session
    leader in the broker — must take the terminal instead, and the stub must not.
    """
    token = wants_controlling_tty.set(True)
    try:
        yield
    finally:
        wants_controlling_tty.reset(token)


@contextlib.contextmanager
def _exec_status() -> Generator[Callable[[], Awaitable[None]]]:
    """Wait asynchronously for the real exec, independently of the program's exit status."""
    reader, writer = socket.socketpair()
    with reader, writer:
        reader.setblocking(False)

        async def check() -> None:
            writer.close()
            # One byte carries the native Linux/macOS errno. EOF leaves the
            # protocol handshake responsible for any later failure.
            data = await asyncio.get_running_loop().sock_recv(reader, 1)
            if data:
                raise OSError(data[0], os.strerror(data[0]))

        with launch_error_socket.set(writer):
            yield check


@contextlib.contextmanager
def launching_configured(
    paths: list[str],
    *,
    writes: list[str] | tuple[str, ...] = (),
    workspace_roots: tuple[str, ...] = (),
    verify_exec: bool = False,
) -> Generator[Callable[[], Awaitable[None]] | None]:
    """Commands started in this block may also read *paths* and change *writes* (the floors still apply)."""
    with launch_workspace.set(workspace_roots), launch_reads.set(tuple(paths)), launch_writes.set(tuple(writes)):
        if verify_exec:
            with _exec_status() as check:
                yield check
        else:
            yield None
