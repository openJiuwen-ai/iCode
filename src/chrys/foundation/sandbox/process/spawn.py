# Copyright (c) Huawei Technologies Co., Ltd. 2026. All rights reserved.

"""Subprocess hooks and the mapping from wait stubs to live command sessions."""

from __future__ import annotations

import contextvars
import errno as errno_mod
import os
import stat as stat_mod
import subprocess
import sys
import weakref
from collections.abc import Callable
from typing import Any, cast

from chrys.foundation.sandbox.process import client as sandbox_client
from chrys.foundation.sandbox.process import launch

_original_execute_child = subprocess.Popen._execute_child  # ty: ignore[unresolved-attribute]
_original_system = os.system
_original_posix_spawn = getattr(os, "posix_spawn", None)
_original_posix_spawnp = getattr(os, "posix_spawnp", None)
# Set while this module starts a stub itself: subprocess may use posix_spawn underneath, and that start is confined.
_starting_stub: contextvars.ContextVar[bool] = contextvars.ContextVar("sandbox_starting_stub", default=False)
# Programs a sandboxed process can't exec (macOS refuses setuid binaries in a
# sandbox) that read no files: the broker runs them unconfined, after checking
# the resolved program against its own copy of this list.
UNCONFINED_COMMANDS = frozenset({"/bin/ps"})


def _patched_system(command):
    """In a tool call, a shell command goes through ``subprocess``, so it starts confined like any command."""
    if sandbox_client.current_scope.get() is None or sandbox_client.runtime() is None:
        return _original_system(command)
    code = subprocess.call(command, shell=True, stdin=subprocess.DEVNULL)  # noqa: S602 — os.system's own contract
    return (-code) & 0x7F if code < 0 else (code & 0xFF) << 8  # a wait status, as os.system returns


def _guarded_spawn(original: Any) -> Any:
    """``os.posix_spawn[p]`` in a tool call: refused, since what it starts would bypass the broker.

    A tool's programs start through ``subprocess``, which this module hands to
    the broker, confined; only that path may reach ``posix_spawn`` underneath.
    """

    def spawn(*args: Any, **kwargs: Any) -> Any:
        if (
            not _starting_stub.get()
            and sandbox_client.runtime() is not None
            and sandbox_client.current_scope.get() is not None
        ):
            raise PermissionError(
                errno_mod.EPERM,
                "sandbox: start programs with subprocess in a tool call; posix_spawn would run unconfined",
            )
        return original(*args, **kwargs)

    return spawn


def _program_and_args(args: Any, executable: Any, shell: bool) -> tuple[str, list[str]]:
    argv = [os.fsdecode(args)] if isinstance(args, (str, bytes, os.PathLike)) else [os.fsdecode(a) for a in args]
    if shell:
        # POSIX Popen uses the selected shell as argv[0] too. Bash and zsh
        # select their compatibility mode based on this name.
        argv = [os.fsdecode(executable) if executable else "/bin/sh", "-c", *argv]
    program = os.fsdecode(executable) if executable else argv[0]
    # ``Popen`` refuses these before starting anything; the stub's JSON spec would carry them.
    if any("\0" in arg for arg in (program, *argv)):
        raise ValueError("embedded null byte")
    return program, argv


def _resolve_program(program: str, env: Any, cwd: str) -> str:
    """Resolve after the requested chdir, as POSIX Popen/exec would."""
    if os.sep in program:
        candidate = program if os.path.isabs(program) else os.path.join(cwd, program)
        # Report configuration errors to the spawner before it starts the
        # wait stub. An early stub exit looks like a retryable transport EOF.
        info = os.stat(candidate)
        if stat_mod.S_ISDIR(info.st_mode) or not os.access(candidate, os.X_OK):
            raise PermissionError(errno_mod.EACCES, os.strerror(errno_mod.EACCES), program)
        return candidate
    found = launch.find_program(program, cwd, env)
    if found is None:
        raise FileNotFoundError(2, "No such file or directory", program)
    return found


def _patched_execute_child(self, args, executable, preexec_fn, close_fds, pass_fds, cwd, env, *rest):
    rt = sandbox_client.runtime()
    if rt is None:
        return _original_execute_child(self, args, executable, preexec_fn, close_fds, pass_fds, cwd, env, *rest)
    # *rest* starts at ``startupinfo, creationflags, shell``.
    rest = list(rest)
    shell = bool(rest[2]) if len(rest) > 2 else False
    program, argv = _program_and_args(args, executable, shell)
    if cwd is not None:
        cwd_text = os.fsdecode(cwd)
        if not cwd_text:
            raise FileNotFoundError(2, "No such file or directory", cwd_text)
        if not os.path.isabs(cwd_text):
            cwd_text = os.path.join(os.getcwd(), cwd_text)
        if not stat_mod.S_ISDIR(os.stat(cwd_text).st_mode):
            raise NotADirectoryError(errno_mod.ENOTDIR, os.strerror(errno_mod.ENOTDIR), cwd_text)
    else:
        try:
            cwd_text = os.getcwd()
        except FileNotFoundError:
            # POSIX can inherit an unlinked directory, but never substitute
            # a different working directory when iCode has since moved.
            if not rt.shares_broker_cwd():
                raise
            cwd_text = None
    resolved = _resolve_program(program, env, cwd_text or ".")
    unconfined = os.path.realpath(resolved) in UNCONFINED_COMMANDS
    stub_sock, slot_id = rt.reserve_slot(sandbox_client.current_scope.get(), unconfined=unconfined, cwd=cwd_text)
    spec = {"program": resolved if unconfined else program, "cwd": cwd_text, "pass_fds": list(pass_fds)}
    if launch.wants_controlling_tty.get():
        # The stub leads a session of its own but leaves the terminal to the command.
        spec["ctty"] = True
        preexec_fn = cast(Any, os).setsid
    if not unconfined and (channel := launch.launch_error_socket.get()) is not None and channel.fileno() >= 0:
        # Carry the launcher's close-on-exec channel through the existing fd map.
        spec["exec_error_fd"] = channel.fileno()
        spec["pass_fds"].append(channel.fileno())
    stub_argv = [
        sys.executable,
        "-I",
        "-S",
        str(sandbox_client.RUNTIME_DIR / "stub.py"),
        str(stub_sock.fileno()),
        _json(spec),
        # Preserve argument boundaries and byte lengths across both execs.
        # A single ASCII-escaped JSON argument can exceed the OS limit.
        *argv,
    ]
    if len(rest) > 2:
        rest[2] = False  # the stub argv is never a shell string
    starting = _starting_stub.set(True)
    try:
        _original_execute_child(
            self,
            stub_argv,
            sys.executable,
            preexec_fn,
            close_fds,
            (*spec["pass_fds"], stub_sock.fileno()),
            None,
            env,
            *rest,
        )
        _link_session(self.pid, rt, slot_id, weakref.ref(self))
    finally:
        _starting_stub.reset(starting)
        stub_sock.close()


def _link_session(
    stub_pid: int,
    rt: sandbox_client.Runtime,
    slot_id: int,
    proc_ref: Callable[[], subprocess.Popen | None] | None = None,
) -> None:
    """Make iCode's process handling of the stub reach the command behind it."""
    import psutil

    from chrys.foundation.platform import process

    found: list[int] = []
    runtime_ref = weakref.ref(rt)
    broker_pid = rt.broker_pid()
    try:
        stub_created = psutil.Process(stub_pid).create_time()
    except psutil.NoSuchProcess:
        stub_created = None

    def resolve() -> int:
        """The command's session; 0 while it hasn't started, -1 once it is gone (its pid may be reused)."""
        try:
            if psutil.Process(stub_pid).create_time() != stub_created:
                return -1  # The caller's pid now names an unrelated process.
        except psutil.NoSuchProcess:
            pass  # Its original command may still have living descendants.
        if not found:
            runtime = runtime_ref()
            if runtime is None:
                return -1
            pid = runtime.slot_pid(slot_id)
            if pid <= 0:
                owner = proc_ref() if proc_ref is not None else None
                if proc_ref is not None and (owner is None or owner.returncode is not None):
                    return -1
                return 0
            found.append(pid)
        pid = found[0]
        if pid < 0 or not _still_the_command(pid, broker_pid):
            found[0] = -1
            return -1
        return pid

    process.link_process_session(stub_pid, resolve)


def _still_the_command(pid: int, broker_pid: int) -> bool:
    """Whether the session the broker started as *pid* still has a member.

    Its leader may have exited while what it started lives on in the session;
    the kernel doesn't hand out a pid still in use as a session id, so while a
    member remains the number can't belong to anyone else. Empty, it is gone.
    """
    if sys.platform == "win32":
        return False
    import psutil

    try:
        if os.getsid(pid) == pid and psutil.Process(pid).ppid() == broker_pid:
            return True
    except OSError, psutil.Error:
        pass
    for other in psutil.pids():
        try:
            if other != pid and os.getsid(other) == pid:
                return True
        except OSError:
            continue
    return False


def _json(value: Any) -> str:
    import json

    return json.dumps(value, separators=(",", ":"))


def install() -> None:
    os.system = _patched_system  # ty: ignore[invalid-assignment]
    if sys.platform != "win32" and _original_posix_spawn is not None:
        os.posix_spawn = _guarded_spawn(_original_posix_spawn)
    if sys.platform != "win32" and _original_posix_spawnp is not None:
        os.posix_spawnp = _guarded_spawn(_original_posix_spawnp)
    subprocess.Popen._execute_child = _patched_execute_child  # ty: ignore[unresolved-attribute]


def uninstall() -> None:
    subprocess.Popen._execute_child = _original_execute_child  # ty: ignore[unresolved-attribute]
    os.system = _original_system
    if sys.platform != "win32" and _original_posix_spawn is not None:
        os.posix_spawn = _original_posix_spawn
    if sys.platform != "win32" and _original_posix_spawnp is not None:
        os.posix_spawnp = _original_posix_spawnp
